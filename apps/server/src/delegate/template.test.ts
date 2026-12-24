import { describe, expect, it } from "vitest";
import type { AlertRow } from "../db/schema.js";
import { DEFAULT_MESSAGE_TEMPLATE, effectiveMessageTemplate, renderMessageTemplate, templateVariables } from "./template.js";

const alert = {
  id: 7,
  fingerprint: "fp1",
  alertName: "HighCpu",
  severity: "critical",
  labels: { job: "api", namespace: "prod" },
  annotations: { summary: "CPU is high" },
  generatorUrl: "http://prom/graph",
  startsAt: new Date("2026-01-02T03:04:05.000Z"),
  endsAt: null,
  resolvedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} satisfies AlertRow;

const ctx = { timesFired: 3, ruleName: "cpu rule", publicUrl: "https://hermano.example.com" };

describe("renderMessageTemplate", () => {
  const vars = templateVariables(alert, ctx);

  it("substitutes alert fields, counts, rule name and dashboard link", () => {
    const out = renderMessageTemplate("{{alertName}} ({{severity}}) x{{timesFired}} via {{ruleName}} {{dashboardUrl}}", vars);
    expect(out).toBe("HighCpu (critical) x3 via cpu rule https://hermano.example.com/alerts/7");
  });

  it("exposes individual and combined labels and annotations", () => {
    expect(renderMessageTemplate("{{labels.namespace}} / {{annotations.summary}} / {{labels}}", vars)).toBe(
      "prod / CPU is high / job=api, namespace=prod",
    );
  });

  it("renders unknown variables as empty without failing", () => {
    expect(renderMessageTemplate("a{{nope}}b{{labels.missing}}c{{ toString }}d{{constructor}}", vars)).toBe("abcd");
  });

  it("tolerates whitespace inside braces and leaves malformed references alone", () => {
    expect(renderMessageTemplate("{{ alertName }} {{ }} {{", vars)).toBe("HighCpu {{ }} {{");
  });

  it("reports resolved alerts as resolved", () => {
    expect(templateVariables({ ...alert, resolvedAt: new Date() }, ctx).status).toBe("resolved");
  });

  it("renders the built-in template with every field", () => {
    const out = renderMessageTemplate(DEFAULT_MESSAGE_TEMPLATE, vars);
    expect(out).toContain("Alert: HighCpu");
    expect(out).toContain("Times fired: 3");
    expect(out).toContain("Labels: job=api, namespace=prod");
    expect(out).toContain("Dashboard: https://hermano.example.com/alerts/7");
  });
});

describe("effectiveMessageTemplate", () => {
  it("prefers the rule override, then the default, then the built-in", () => {
    expect(effectiveMessageTemplate("rule", "default")).toBe("rule");
    expect(effectiveMessageTemplate(null, "default")).toBe("default");
    expect(effectiveMessageTemplate("  ", "default")).toBe("default");
    expect(effectiveMessageTemplate(null, null)).toBe(DEFAULT_MESSAGE_TEMPLATE);
    expect(effectiveMessageTemplate("", "")).toBe(DEFAULT_MESSAGE_TEMPLATE);
  });
});
