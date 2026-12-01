import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  poweredByHeader: false,
  skipTrailingSlashRedirect: true,
  serverExternalPackages: ["cheerio"],
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [
        {
          source: "/:file((?!api/|_next/|search-ui/).+\\.(?!(?:html?|aspx?|php)$)[^./]+)",
          destination: "/api/site-file",
        },
      ],
      fallback: [],
    };
  },
};

export default config;
