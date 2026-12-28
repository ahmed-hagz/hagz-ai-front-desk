export declare class MediaAuthorizationError extends Error {
    constructor(message: string);
}
export interface IssueOptions {
    /** URL lifetime in ms (default 15 min). */
    ttlMs?: number;
    /** Clock override for deterministic tests. */
    now?: Date;
}
export interface VerifyOptions {
    /** Clock override for deterministic tests. */
    now?: Date;
}
/**
 * Mint a time-limited presigned URL for a clinic-owned object. Throws
 * `MediaAuthorizationError` when `objectKey` lies outside the clinic's prefix.
 */
export declare function issuePresignedUrl(clinicId: number, objectKey: string, opts?: IssueOptions): string;
/**
 * Verify a presigned URL: signature must match and the expiry must not have passed
 * (`now` overridable for tests). Returns false for malformed/expired/tampered URLs.
 */
export declare function verifyPresignedUrl(url: string, opts?: VerifyOptions): boolean;
