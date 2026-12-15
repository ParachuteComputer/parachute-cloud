import type { Parsed } from "./bytes.ts";
/** Is this IP address one no push should go to? An IPv4-mapped IPv6 address is checked as its IPv4 address. Anything
 *  that isn't an IP address counts as private (refused). */
export declare function isPrivateIp(ip: string): boolean;
/** Is this host written as an IP address (as URL leaves it: dotted IPv4, bracketed IPv6)? */
export declare const isIpLiteral: (host: string) => boolean;
export type EndpointOptions = {
    /** plain http to this machine, and loopback addresses: for tests only */
    allowLoopback?: boolean;
    /** the caller's own rules, checked after the scheme and before the private-address check: "allow" (a push server
     *  the operator trusts on a private network), "refuse" (a host it must never reach), or undefined (no opinion) */
    guard?: (u: URL) => "allow" | "refuse" | undefined;
};
/** A push endpoint, normalised (URL's href), or why it isn't one. */
export declare function validateEndpoint(raw: unknown, o?: EndpointOptions): Parsed<string>;
