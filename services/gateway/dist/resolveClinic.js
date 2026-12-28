/**
 * Resolve clinic by phone_number_id via HTTP call to engine (T025, FR-003).
 *
 * The gateway MUST NOT import engine DB modules directly — that fails in Docker
 * because the gateway image doesn't include engine source files. Instead, the
 * gateway calls the engine's internal endpoint over the compose network.
 *
 * Engine endpoint: GET /internal/clinic/:phoneNumberId
 * Response: { clinicId, name, tz } or 404
 */
import { internalHeaders } from "./internalAuth.js";
/**
 * Resolve a clinic by its phone_number_id via the engine's internal API.
 * Returns null if not found (404) or on any error.
 */
export async function resolveClinicByPhoneNumberId(phoneNumberId, engineUrl) {
    try {
        const url = `${engineUrl}/internal/clinic/${encodeURIComponent(phoneNumberId)}`;
        // The engine guards /internal with the shared secret: without the header every inbound
        // message resolved to "clinic not found" once INTERNAL_API_TOKEN was set.
        const response = await fetch(url, { headers: internalHeaders() });
        if (response.status === 404) {
            return null;
        }
        if (!response.ok) {
            console.error(`[gateway] Engine clinic lookup failed: ${response.status} ${response.statusText}`);
            return null;
        }
        const data = (await response.json());
        return {
            id: data.clinicId,
            name: data.name,
            tz: data.tz,
        };
    }
    catch (err) {
        console.error("[gateway] Engine clinic lookup error:", err);
        return null;
    }
}
/**
 * A clinic's own Cloud API credentials (2026-12-13). Null means the clinic has none: the caller must
 * fail closed rather than send on anything else.
 */
export async function resolveCloudCredentials(clinicId, engineUrl) {
    try {
        const url = `${engineUrl}/internal/whatsapp/cloud-credentials/${encodeURIComponent(String(clinicId))}`;
        const response = await fetch(url, { headers: internalHeaders() });
        if (!response.ok) {
            if (response.status !== 404) {
                console.error(`[gateway] Cloud credential lookup failed: ${response.status} ${response.statusText}`);
            }
            return null;
        }
        const data = (await response.json());
        if (!data.phoneNumberId || !data.accessToken)
            return null;
        return { phoneNumberId: data.phoneNumberId, accessToken: data.accessToken };
    }
    catch (err) {
        console.error("[gateway] Cloud credential lookup error:", err);
        return null;
    }
}
