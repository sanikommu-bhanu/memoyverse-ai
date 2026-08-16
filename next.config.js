/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    // Native and filesystem-dependent packages must not be bundled. pdfkit in
    // particular reads its standard-14 font metric files (.afm) from its own
    // package directory at runtime; bundling it breaks those paths and PDF
    // generation fails with a missing-font error only in production.
    serverComponentsExternalPackages: [
      "pdf-parse", "mammoth", "firebase-admin", "tesseract.js",
      "sharp", "canvas", "pdfjs-dist", "pdfkit",
    ],
  },
  images: {
    remotePatterns: [
      { protocol:"https", hostname:"images.unsplash.com" },
      { protocol:"https", hostname:"firebasestorage.googleapis.com" },
      { protocol:"https", hostname:"lh3.googleusercontent.com" },
    ],
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      // Don't bundle server-only modules on client
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false, path: false, crypto: false,
      };
    }
    return config;
  },
};
