import type { Rating } from '@/lib/catalog';

export function Stars({ rating }: { rating: Rating }) {
  if (rating.count === 0) return <span className="stars muted">No reviews yet</span>;
  const filled = Math.round(rating.average);
  return (
    <span
      className="stars"
      role="img"
      aria-label={`Rated ${rating.average.toFixed(1)} out of 5 from ${rating.count} reviews`}
    >
      <span aria-hidden="true">
        {'★'.repeat(filled)}
        {'☆'.repeat(5 - filled)}
      </span>{' '}
      <span className="muted" aria-hidden="true">
        ({rating.count})
      </span>
    </span>
  );
}
