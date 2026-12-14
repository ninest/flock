// Datacenter networks: hosting providers' networks, by owner (ASN, as DB-IP's IP to ASN Lite
// names them). A web page sent from one is a Bot (ADR 0009): people browse from home, mobile and office networks, while
// headless browsers faking a normal Chrome or Safari user agent run on cloud servers.
// Cloudflare (13335, WARP) and Apple (714, 6185: iCloud Private Relay) are deliberately left off,
// so privacy-minded people still count. Akamai's CDN networks also carry Private Relay, so of
// Akamai's only Linode's cloud network is listed.
export const DATACENTER_NETWORKS: ReadonlySet<number> = new Set([
  16509, 14618, 8987, // Amazon Web Services
  396982, 15169, 19527, // Google Cloud, and Google's main network (Googlebot renders JavaScript)
  8075, // Microsoft Azure
  31898, 54253, // Oracle Cloud
  36351, // IBM Cloud
  14061, // DigitalOcean
  63949, // Linode (Akamai Cloud)
  20473, // Vultr (The Constant Company)
  24940, 213230, // Hetzner
  16276, // OVHcloud
  45102, 37963, 134963, // Alibaba Cloud
  132203, 45090, // Tencent Cloud
  136907, // Huawei Cloud
  51167, // Contabo
  12876, // Scaleway
  60781, 28753, 205544, 395954, 30633, 7203, 27411, 396190, // Leaseweb
  8560, // IONOS
  197540, // netcup
  47583, // Hostinger
  36007, // Kamatera
  9009, // M247
  40509, // Fly.io
  40676, // Psychz Networks
  60068, // Datacamp (CDN77)
  203020, // HostRoyale
  396986 // ByteDance (Bytespider)
])

/** Whether a network owner (ASN) runs a datacenter network; an unknown owner never does. */
export const isDatacenterNetwork = (asn: number | null) => asn !== null && DATACENTER_NETWORKS.has(asn)
