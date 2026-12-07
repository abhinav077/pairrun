import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Publish source maps with the browser code, so an error's stack or a
  // request's initiator can be traced to the original file and line. pairrun
  // needs this to name the line that caused a problem. This shop's code is
  // public anyway; a closed-source app might keep its maps private instead.
  productionBrowserSourceMaps: true,
};

export default nextConfig;
