import { describe, expect, it } from "vitest";
import snapshot from "./registry.snapshot.json";
import { KINDS, TYPES } from "./registry";
import { KIND_LOGO, LOGOS } from "./logos";

describe("registry mirror", () => {
  it("matches dashboard-core's types", () => {
    const ours = TYPES.map((t) => ({
      id: t.id,
      available: t.available,
      credentials: t.credentials,
      credentialRequired: t.credentialRequired,
      operation: t.operation,
      minRefreshSeconds: t.minRefreshSeconds,
      preparationOnly: t.preparationOnly,
      fields: t.fields.map((f) => ({ key: f.key, type: f.type, required: f.required, default: f.default, choices: f.choices, min: f.min, max: f.max, section: f.section })),
    }));
    const theirs = snapshot.types.map((t) => ({
      id: t.id,
      available: t.available,
      credentials: t.credentials,
      credentialRequired: t.credentialRequired,
      operation: "operation" in t ? t.operation : undefined,
      minRefreshSeconds: "minRefreshSeconds" in t ? t.minRefreshSeconds : undefined,
      preparationOnly: "preparationOnly" in t ? t.preparationOnly : undefined,
      fields: t.fields.map((f) => ({
        key: f.key,
        type: f.type,
        required: f.required,
        default: "default" in f ? f.default : undefined,
        choices: "choices" in f ? f.choices : undefined,
        min: "min" in f ? f.min : undefined,
        max: "max" in f ? f.max : undefined,
        section: "section" in f ? f.section : undefined,
      })),
    }));
    expect(ours).toEqual(theirs);
  });

  it("matches dashboard-core's credential kinds", () => {
    const ours = KINDS.map((k) => ({ kind: k.kind, fields: k.fields.map((f) => ({ key: f.key, secret: f.secret, optional: f.optional ?? false })) }));
    const theirs = snapshot.credentials.map((k) => ({ kind: k.kind, fields: k.fields.map((f) => ({ key: f.key, secret: f.secret, optional: "optional" in f ? f.optional : false })) }));
    expect(ours).toEqual(theirs);
  });

  it("has a mark for every type, day and night", () => {
    for (const t of TYPES) {
      expect(LOGOS[t.id].day).toMatch(/^<svg/);
      expect(LOGOS[t.id].night).toMatch(/^<svg/);
    }
    expect(KIND_LOGO.OAUTH2_CLIENT_CREDENTIALS?.day).toContain("currentColor");
  });
});
