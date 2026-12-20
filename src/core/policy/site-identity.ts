export const DEFAULT_MULTI_TENANT_SUBDOMAINS = [
  ".substack.com",
  ".wordpress.com",
  ".blogspot.com",
  ".tumblr.com",
  ".ghost.io",
  ".beehiiv.com",
  ".buttondown.email",
  ".buttondown.com",
  ".micro.blog",
  ".myshopify.com",
  ".mybigcommerce.com",
  ".bigcartel.com",
  ".wixsite.com",
  ".squarespace.com",
  ".bandcamp.com",
] as const;

export interface SiteIdentity {
  siteKey: string;
  hostname: string;
  homepageUrl: string;
  substackSlug: string | null;
  isMultiTenant: boolean;
  isExcluded: boolean;
  exclusionReason?: string;
}

export interface ExtractSiteIdentityOptions {
  multiTenantSubdomains?: readonly string[];
  excludedDomains?: ReadonlySet<string>;
}

function normalizeHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^www\./, "");
}

function matchDomainSet(host: string, domainSet: ReadonlySet<string>): string | null {
  for (const rawDomain of domainSet) {
    const domain = normalizeHost(rawDomain);
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`)) return domain;
  }
  return null;
}

export function detectSubstackSlug(homepageUrl: string): string | null {
  try {
    const u = new URL(homepageUrl);
    const host = normalizeHost(u.hostname);
    if (host.endsWith(".substack.com")) {
      const slug = host.slice(0, -".substack.com".length);
      return slug ? slug : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Derives a canonical site identity (`siteKey`, `homepageUrl`, multi-tenant flag)
 * from a URL, isolating hosted storefronts, blogs, and newsletters.
 */
export function extractSiteIdentity(
  rawUrl: string,
  options: ExtractSiteIdentityOptions = {}
): SiteIdentity | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;

  const host = normalizeHost(u.hostname);
  if (!host) return null;

  if (options.excludedDomains) {
    const matched = matchDomainSet(host, options.excludedDomains);
    if (matched) {
      return {
        siteKey: host,
        hostname: host,
        homepageUrl: `https://${host}/`,
        substackSlug: null,
        isMultiTenant: false,
        isExcluded: true,
        exclusionReason: `Excluded domain (${matched})`,
      };
    }
  }

  const substackSlug = detectSubstackSlug(u.toString());
  if (substackSlug) {
    return {
      siteKey: host,
      hostname: host,
      homepageUrl: `https://${host}/`,
      substackSlug,
      isMultiTenant: true,
      isExcluded: false,
    };
  }

  const multiTenantSubdomains = options.multiTenantSubdomains ?? DEFAULT_MULTI_TENANT_SUBDOMAINS;
  if (multiTenantSubdomains.some((suffix) => host.endsWith(suffix))) {
    return {
      siteKey: host,
      hostname: host,
      homepageUrl: `https://${host}/`,
      substackSlug: null,
      isMultiTenant: true,
      isExcluded: false,
    };
  }

  const segs = u.pathname.split("/").filter(Boolean);
  if (host === "medium.com" && segs[0]) {
    const root = segs[0];
    const rootLower = root.toLowerCase();
    if (
      rootLower === "p" ||
      rootLower === "tag" ||
      rootLower === "search" ||
      rootLower === "topics"
    ) {
      return {
        siteKey: host,
        hostname: host,
        homepageUrl: `https://${host}/`,
        substackSlug: null,
        isMultiTenant: true,
        isExcluded: true,
        exclusionReason: "Generic Medium route",
      };
    }
    return {
      siteKey: `medium.com/${rootLower}`,
      hostname: host,
      homepageUrl: `https://medium.com/${root}`,
      substackSlug: null,
      isMultiTenant: true,
      isExcluded: false,
    };
  }

  if ((host === "buttondown.com" || host === "buttondown.email") && segs[0]) {
    const slug = segs[0].toLowerCase();
    return {
      siteKey: `buttondown.com/${slug}`,
      hostname: host,
      homepageUrl: `https://${host}/${segs[0]}`,
      substackSlug: null,
      isMultiTenant: true,
      isExcluded: false,
    };
  }

  if (host === "substack.com" && segs[0]?.startsWith("@")) {
    const handle = segs[0].toLowerCase();
    return {
      siteKey: `substack.com/${handle}`,
      hostname: host,
      homepageUrl: `https://substack.com/${segs[0]}`,
      substackSlug: null,
      isMultiTenant: true,
      isExcluded: false,
    };
  }

  return {
    siteKey: host,
    hostname: host,
    homepageUrl: `https://${host}/`,
    substackSlug: null,
    isMultiTenant: false,
    isExcluded: false,
  };
}
