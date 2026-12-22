# The recipes app on a real PHP server (FrankenPHP), for docker-compose.yml.
FROM dunglas/frankenphp:1-php8.5
RUN install-php-extensions pdo_pgsql zip
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
WORKDIR /app
COPY composer.json composer.lock ./
RUN composer install --no-dev --no-interaction --no-progress --no-scripts --no-autoloader
COPY . .
RUN composer install --no-dev --no-interaction --no-progress \
  && cp .env.example .env \
  && php artisan key:generate --force
# Plain HTTP on one port, for every host name.
ENV SERVER_NAME=:8000
