/**
 * T-700 PR C-0: Deploy workflows (`deploy-staging.yml`, `deploy-prod.yml`) gate deploys via a
 * `ci-green` job that polls GitHub check-runs by exact job `name:` from `ci.yml`. If a job is
 * renamed in `ci.yml`, misspelled in `REQUIRED`, or omitted from `REQUIRED` (as `door contracts`
 * used to be), the gate either deadlocks on a missing check name or ships without waiting for
 * that job. This suite holds all three workflows to exact agreement.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");

type WorkflowDoc = {
  jobs?: Record<
    string,
    {
      name?: unknown;
      env?: Record<string, unknown>;
    }
  >;
};

function parseWorkflow(yamlText: string, label: string): WorkflowDoc {
  const doc = Bun.YAML.parse(yamlText);
  if (!doc || typeof doc !== "object") {
    throw new Error(`${label}: expected YAML mapping at root`);
  }
  return doc as WorkflowDoc;
}

/** GitHub Actions names each check-run after the job's `name:` when set, otherwise its job ID. */
function extractCiJobs(ciYaml: string): Map<string, string> {
  const doc = parseWorkflow(ciYaml, "ci.yml");
  const jobs = doc.jobs;
  if (!jobs || typeof jobs !== "object" || Object.keys(jobs).length === 0) {
    throw new Error("ci.yml: no jobs defined");
  }
  const byId = new Map<string, string>();
  for (const [jobId, job] of Object.entries(jobs)) {
    const checkName = typeof job?.name === "string" && job.name.trim() !== "" ? job.name.trim() : jobId;
    byId.set(jobId, checkName);
  }
  return byId;
}

function extractRequiredChecks(deployYaml: string, label: string): string[] {
  const doc = parseWorkflow(deployYaml, label);
  const required = doc.jobs?.["ci-green"]?.env?.REQUIRED;
  if (typeof required !== "string") {
    throw new Error(`${label}: missing jobs.ci-green.env.REQUIRED string`);
  }
  const names = required
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (names.length === 0) {
    throw new Error(`${label}: jobs.ci-green.env.REQUIRED is empty`);
  }
  return names;
}

function findWorkflowAgreementErrors(ciYaml: string, deployYaml: string, label: string): string[] {
  const errors: string[] = [];
  const ciById = extractCiJobs(ciYaml);
  const ciNames = new Set(ciById.values());
  const required = extractRequiredChecks(deployYaml, label);

  const seen = new Set<string>();
  for (const name of required) {
    if (seen.has(name)) {
      errors.push(`${label}: duplicate required check ${JSON.stringify(name)}`);
    }
    seen.add(name);
    if (!ciNames.has(name)) {
      errors.push(`${label}: required check ${JSON.stringify(name)} does not match any job check name in ci.yml`);
    }
  }

  for (const [jobId, checkName] of ciById.entries()) {
    if (!seen.has(checkName)) {
      errors.push(`${label}: missing required check for ci.yml job ${jobId} (${JSON.stringify(checkName)})`);
    }
  }

  return errors;
}

const ciSource = readFileSync(join(WORKFLOWS, "ci.yml"), "utf8");
const stagingSource = readFileSync(join(WORKFLOWS, "deploy-staging.yml"), "utf8");
const prodSource = readFileSync(join(WORKFLOWS, "deploy-prod.yml"), "utf8");

describe("workflow required checks agree with ci.yml", () => {
  test("ci.yml defines the door-parity (door contracts) job with its check name", () => {
    const ciJobs = extractCiJobs(ciSource);
    const doorName = ciJobs.get("door-parity");
    expect(doorName).toBeDefined();
    expect(doorName).toContain("door contracts");
  });

  for (const [label, source] of [
    ["deploy-staging.yml", stagingSource],
    ["deploy-prod.yml", prodSource],
  ] as const) {
    test(`${label} requires every ci.yml job by exact check name (including door contracts)`, () => {
      const errors = findWorkflowAgreementErrors(ciSource, source, label);
      expect(errors).toEqual([]);
      const required = extractRequiredChecks(source, label);
      const doorName = extractCiJobs(ciSource).get("door-parity")!;
      expect(required).toContain(doorName);
    });
  }

  test("deploy-staging.yml and deploy-prod.yml require the exact same check set", () => {
    const stagingRequired = extractRequiredChecks(stagingSource, "deploy-staging.yml").sort();
    const prodRequired = extractRequiredChecks(prodSource, "deploy-prod.yml").sort();
    expect(stagingRequired).toEqual(prodRequired);
  });

  test("goes red if a required check name is misspelled", () => {
    const doorName = extractCiJobs(ciSource).get("door-parity")!;
    const misspelled = stagingSource.replace(doorName, `${doorName} typo`);
    expect(misspelled).not.toBe(stagingSource);
    const errors = findWorkflowAgreementErrors(ciSource, misspelled, "deploy-staging.yml");
    expect(errors.some((e) => e.includes("does not match any job check name"))).toBe(true);
    expect(errors.some((e) => e.includes("missing required check for ci.yml job door-parity"))).toBe(true);
  });

  test("goes red if the job ID is used instead of the job's GitHub check name", () => {
    const doorName = extractCiJobs(ciSource).get("door-parity")!;
    const usingJobId = prodSource.replace(doorName, "door-parity");
    expect(usingJobId).not.toBe(prodSource);
    const errors = findWorkflowAgreementErrors(ciSource, usingJobId, "deploy-prod.yml");
    expect(errors.some((e) => e.includes('"door-parity" does not match any job check name'))).toBe(true);
    expect(errors.some((e) => e.includes("missing required check for ci.yml job door-parity"))).toBe(true);
  });

  test("goes red if the door contracts check is omitted from a deploy workflow", () => {
    const doorName = extractCiJobs(ciSource).get("door-parity")!;
    const omitted = stagingSource
      .split("\n")
      .filter((line) => line.trim() !== doorName)
      .join("\n");
    expect(omitted).not.toBe(stagingSource);
    const errors = findWorkflowAgreementErrors(ciSource, omitted, "deploy-staging.yml");
    expect(errors).toEqual([
      `deploy-staging.yml: missing required check for ci.yml job door-parity (${JSON.stringify(doorName)})`,
    ]);
  });

  test("goes red if a ci.yml job is renamed without updating deploy workflows", () => {
    const doorName = extractCiJobs(ciSource).get("door-parity")!;
    const renamedCi = ciSource.replace(doorName, "door contracts (renamed)");
    expect(renamedCi).not.toBe(ciSource);
    const errors = findWorkflowAgreementErrors(renamedCi, prodSource, "deploy-prod.yml");
    expect(errors.some((e) => e.includes("does not match any job check name"))).toBe(true);
    expect(errors.some((e) => e.includes('missing required check for ci.yml job door-parity ("door contracts (renamed)")'))).toBe(
      true,
    );
  });

  test("goes red if a required check is duplicated", () => {
    const doorName = extractCiJobs(ciSource).get("door-parity")!;
    const duplicated = stagingSource.replace(doorName, `${doorName}\n        ${doorName}`);
    const errors = findWorkflowAgreementErrors(ciSource, duplicated, "deploy-staging.yml");
    expect(errors).toEqual([`deploy-staging.yml: duplicate required check ${JSON.stringify(doorName)}`]);
  });
});
