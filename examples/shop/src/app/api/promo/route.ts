// Stands in for a promotions service.

export function GET(): Response {
  return Response.json({
    title: 'Winter sale',
    text: '20% off all outdoor gear until Sunday. Free shipping on orders over $50.',
  });
}
