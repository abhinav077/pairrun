<?php

namespace App\Providers;

use Closure;
use Illuminate\Contracts\View\View as ViewContract;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Foundation\Exceptions\Renderer\Mappers\BladeMapper;
use Illuminate\Foundation\Http\Events\RequestHandled;
use Illuminate\Http\Request;
use Illuminate\Pipeline\Pipeline;
use Illuminate\Routing\Route;
use Illuminate\Support\Facades\Blade;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\View;
use Illuminate\Support\ServiceProvider;
use ReflectionClass;
use ReflectionFunction;
use ReflectionMethod;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * OpenTelemetry spans for this app: one for each request and one for each database query, each
 * with the line of this app's code behind it.
 *
 * It needs no package and no PHP extension. OpenTelemetry's own Laravel package needs an extension
 * and says *what* ran, not *where*; this adds the where, in OpenTelemetry's own attributes
 * (`code.stacktrace`, `code.file.path`, `code.line.number`, `code.function.name`). pairrun reads
 * them to name the line behind a finding. Where the spans go comes from the environment
 * (OTEL_EXPORTER_OTLP_ENDPOINT): pairrun sets it, and without it this class does nothing.
 */
class TracingServiceProvider extends ServiceProvider
{
    /** At most this many queries are kept per request. */
    private const MAX_QUERIES = 2000;

    /** @var list<array{start: float, end: float, system: string, sql: string, lines: list<array{string, int}>}> */
    private array $queries = [];

    /** @var array<string, array{string, list<array{string, int}>}> A compiled view => its source and who made it. */
    private array $views = [];

    /** @var array<string, int> */
    private array $bladeLines = [];

    /** @var array{Request, int, float}|null The request that was just answered, its status, and when. */
    private ?array $handled = null;

    public function boot(): void
    {
        $url = getenv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');
        if (! $url && getenv('OTEL_EXPORTER_OTLP_ENDPOINT')) {
            $url = rtrim(getenv('OTEL_EXPORTER_OTLP_ENDPOINT'), '/').'/v1/traces';
        }
        if (! $url || $this->app->runningInConsole()) {
            return;
        }

        Event::listen(function (QueryExecuted $query): void {
            if (count($this->queries) < self::MAX_QUERIES) {
                $end = microtime(true);
                $this->queries[] = [
                    'start' => $end - ($query->time ?? 0) / 1000,
                    'end' => $end,
                    'system' => $query->connection->getDriverName(),
                    'sql' => $query->sql,
                    'lines' => $this->callers(),
                ];
            }
        });
        // A view runs after the controller has returned it, so a query sent from a view has no
        // controller on its stack. Remember which line made each view, to add it.
        View::creator('*', function (ViewContract $view): void {
            $path = $view->getPath();
            $this->views[Blade::getCompiledPath($path)] ??= [$path, $this->callers()];
        });
        Event::listen(function (RequestHandled $event): void {
            $this->giveLength($event->request, $event->response);
            $this->handled = [$event->request, $event->response->getStatusCode(), microtime(true)];
        });
        // After the answer has gone out (see giveLength), so the user doesn't wait for this.
        $this->app->terminating(function () use ($url): void {
            try {
                $this->send($url);
            } catch (Throwable) {
                // Tracing must never break the app.
            } finally {
                [$this->queries, $this->views, $this->handled] = [[], [], null];
            }
        });
    }

    /**
     * PHP's own server and Apache keep the connection open until PHP is done, so the browser would
     * wait for the spans to be sent. With the length it knows it has the whole page. Left alone
     * when something else could still change the length. A length that is already there is
     * replaced: a full-page cache keeps the one of the visit it saved, and changes the page after.
     */
    private function giveLength(Request $request, Response $response): void
    {
        $content = $response->getContent(); // false for a file or a stream
        if (is_string($content) && $response->getStatusCode() === 200 && ! $request->isMethod('HEAD')
            && ! $response->headers->has('Transfer-Encoding')
            && ! ini_get('zlib.output_compression') && ! headers_sent() && ! ob_get_length()) {
            $response->headers->set('Content-Length', (string) strlen($content));
        }
    }

    /**
     * This app's own lines on the stack, innermost first. Not a middleware's `$next($request)`:
     * every query passes through those, so they say nothing about where it came from.
     *
     * @return list<array{string, int}>
     */
    private function callers(): array
    {
        $lines = [];
        foreach (debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS) as $frame) {
            $file = $frame['file'] ?? '';
            $next = is_a($frame['class'] ?? '', Pipeline::class, true) && str_contains($frame['function'], '{closure');
            if (! $next && (isset($this->views[$file]) || $this->isAppFile($file))) {
                $lines[] = [$file, $frame['line'] ?? 0];
            }
        }

        return $lines;
    }

    private function isAppFile(string $file): bool
    {
        return str_starts_with($file, base_path().'/')
            && $file !== __FILE__
            && preg_match('~^(vendor|storage|bootstrap)/|^(public/index\.php|artisan)$~', substr($file, strlen(base_path()) + 1)) === 0;
    }

    /**
     * The stack as pairrun reads it. A compiled view's line becomes the line of its `.blade.php`,
     * and the outermost view is followed by the lines that made it.
     *
     * @param  list<array{string, int}>  $lines
     */
    private function stack(array $lines): string
    {
        $outermost = null;
        foreach ($lines as $index => [$file]) {
            $outermost = isset($this->views[$file]) ? $index : $outermost;
        }
        if ($outermost !== null) {
            array_splice($lines, $outermost + 1, 0, $this->views[$lines[$outermost][0]][1]);
        }
        $all = array_map(function (array $at): array {
            $view = $this->views[$at[0]] ?? null;

            return $view === null ? $at : [$view[0], $this->bladeLine($view[0], $at[1])];
        }, $lines);

        return implode("\n", array_map(
            fn (array $at): string => "File \"{$at[0]}\", line {$at[1]}",
            array_slice(array_values(array_unique($all, SORT_REGULAR)), 0, 8),
        ));
    }

    /** The line of a Blade file that a line of its compiled PHP came from, as Laravel's own error page works it out. */
    private function bladeLine(string $file, int $line): int
    {
        return $this->bladeLines["{$file}:{$line}"] ??= str_ends_with($file, '.blade.php') && class_exists(BladeMapper::class)
            ? $this->app->make(BladeMapper::class)->detectLineNumber($file, $line)
            : $line;
    }

    /** @return array<string, string|int> The code that answers a route: a controller's method or a closure. */
    private function handler(?Route $route): array
    {
        $uses = $route?->getAction('uses');
        if ($uses instanceof Closure) {
            $code = new ReflectionFunction($uses);
            $name = null;
        } elseif (is_string($uses) && str_contains($uses, '@') && class_exists(strstr($uses, '@', true))) {
            [$class, $method] = explode('@', $uses, 2);
            $code = method_exists($class, $method) ? new ReflectionMethod($class, $method) : new ReflectionClass($class);
            // A method the class got from a package (Livewire's pages): the class itself.
            if (! $this->isAppFile((string) $code->getFileName())) {
                $code = new ReflectionClass($class);
            }
            $name = class_basename($class).($code instanceof ReflectionMethod && $method !== '__invoke' ? "::{$method}" : '');
        } else {
            return [];
        }
        if (! $this->isAppFile((string) $code->getFileName())) {
            return [];
        }

        return array_filter([
            'code.file.path' => $code->getFileName(),
            'code.line.number' => $code->getStartLine(),
            'code.function.name' => $name,
        ]);
    }

    private function send(string $url): void
    {
        if ($this->handled === null) {
            return;
        }
        [$request, $status, $end] = $this->handled;
        $trace = bin2hex(random_bytes(16));
        $root = bin2hex(random_bytes(8));
        $route = $request->route();
        $route = $route instanceof Route ? $route : null;

        $spans = [[
            'traceId' => $trace,
            'spanId' => $root,
            'name' => $request->method().' '.($route?->uri() ?? ''),
            'kind' => 2, // SERVER
            'startTimeUnixNano' => $this->nanoseconds((float) $request->server('REQUEST_TIME_FLOAT', $end)),
            'endTimeUnixNano' => $this->nanoseconds($end),
            'attributes' => $this->attributes([
                'http.request.method' => $request->method(),
                'url.path' => $request->getPathInfo(),
                'http.response.status_code' => $status,
                ...($route === null ? [] : ['http.route' => '/'.ltrim($route->uri(), '/')]),
                ...$this->handler($route),
            ]),
            'status' => ['code' => $status >= 500 ? 2 : 0],
        ]];
        foreach ($this->queries as $query) {
            $stack = $this->stack($query['lines']);
            $spans[] = [
                'traceId' => $trace,
                'spanId' => bin2hex(random_bytes(8)),
                'parentSpanId' => $root,
                'name' => strtok($query['sql'], ' ') ?: 'query',
                'kind' => 3, // CLIENT
                'startTimeUnixNano' => $this->nanoseconds($query['start']),
                'endTimeUnixNano' => $this->nanoseconds($query['end']),
                'attributes' => $this->attributes([
                    'db.system.name' => ['pgsql' => 'postgresql', 'sqlsrv' => 'microsoft.sql_server'][$query['system']] ?? $query['system'],
                    'db.query.text' => $query['sql'],
                    ...($stack === '' ? [] : ['code.stacktrace' => $stack]),
                ]),
            ];
        }

        $body = json_encode(['resourceSpans' => [[
            'resource' => ['attributes' => $this->attributes(['service.name' => (string) config('app.name')])],
            'scopeSpans' => [['scope' => ['name' => 'app.tracing'], 'spans' => $spans]],
        ]]], JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE);
        @file_get_contents($url, false, stream_context_create(['http' => [
            'method' => 'POST',
            'header' => 'Content-Type: application/json',
            'content' => $body,
            'timeout' => 2,
        ]]));
    }

    private function nanoseconds(float $seconds): string
    {
        return sprintf('%d', (int) round($seconds * 1e6)).'000';
    }

    /**
     * @param  array<string, string|int>  $values
     * @return list<array{key: string, value: array<string, string>}>
     */
    private function attributes(array $values): array
    {
        return array_map(fn (string $key, string|int $value): array => [
            'key' => $key,
            'value' => is_int($value) ? ['intValue' => (string) $value] : ['stringValue' => $value],
        ], array_keys($values), $values);
    }
}
