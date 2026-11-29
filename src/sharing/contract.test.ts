import { describe, expect, it } from "vitest";
import snapshot from "./contract.snapshot.json";
import { ENDPOINTS, ERRORS, EVENTS, GENERAL_ACCESS, INVITE_ROLES, LIMITS, REVOKED_REASONS, SHARE_ID_LENGTH, VIEWER_ROLES } from "./contract";

describe("sharing contract mirror", () => {
  it("matches trama-server's tables", () => {
    expect({
      generalAccess: GENERAL_ACCESS,
      inviteRoles: INVITE_ROLES,
      viewerRoles: VIEWER_ROLES,
      events: EVENTS,
      revokedReasons: REVOKED_REASONS,
      errors: ERRORS,
      endpoints: ENDPOINTS,
      limits: LIMITS,
      shareIdLength: SHARE_ID_LENGTH,
    }).toEqual(snapshot);
  });
});
