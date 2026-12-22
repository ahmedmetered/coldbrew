// Some AI apps start the connector with NODE_USE_SYSTEM_CA=1. Node then also trusts the intermediate certificates Windows has stored,
// and refuses good sites with UNABLE_TO_GET_ISSUER_CERT. This keeps the system's root certificates (company ones too) and drops the rest.
// Certificates are still checked in full.
import tls from "node:tls";
import { X509Certificate } from "node:crypto";

export const isRoot = pem => { try { const c = new X509Certificate(pem); return c.subject === c.issuer && c.verify(c.publicKey); } catch { return false; } };
export function trustRootsOnly(env = process.env) {
  if (env.NODE_USE_SYSTEM_CA !== "1" || !tls.setDefaultCACertificates) return false; // older Node: nothing to do
  tls.setDefaultCACertificates([...tls.getCACertificates("bundled"), ...tls.getCACertificates("extra"), ...tls.getCACertificates("system").filter(isRoot)]);
  return true;
}
