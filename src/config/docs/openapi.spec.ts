import { buildOpenApiSpec } from "./openapi";
import {
  PlanType,
  SubscriptionStatus,
} from "../../entities/OrganizationLicense";
import { GitTool, LicenseStatus } from "../../entities/UserLicense";

type EnumSchema = { enum?: string[] };

const schemaEnum = (name: string): string[] => {
  const spec = buildOpenApiSpec() as {
    components?: { schemas?: Record<string, EnumSchema> };
  };
  return [...(spec.components?.schemas?.[name]?.enum ?? [])].sort();
};

// The documented values are the ones clients send, and the entity enums are
// the ones Postgres accepts: a value on one side only is a request the docs
// allow and the database refuses, as `forgejo` was.
describe("OpenAPI enum schemas match the entity enums", () => {
  it.each([
    ["GitTool", GitTool],
    ["LicenseStatus", LicenseStatus],
    ["PlanType", PlanType],
    ["SubscriptionStatus", SubscriptionStatus],
  ])("%s", (name, entityEnum) => {
    expect(schemaEnum(name)).toEqual(
      [...(Object.values(entityEnum) as string[])].sort(),
    );
  });
});
