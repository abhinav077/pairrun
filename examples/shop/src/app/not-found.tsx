import Link from 'next/link';

export default function NotFound() {
  return (
    <>
      <h1 className="page-title">Page not found</h1>
      <p>
        That page doesn&apos;t exist.{' '}
        <Link href="/" prefetch={false}>
          Back to the shop
        </Link>
      </p>
    </>
  );
}
