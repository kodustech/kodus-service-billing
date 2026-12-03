import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Self-serve organization deletion: the freeze marker and
 * post-purge tombstone, and the refunds of charges taken after the owner
 * confirmed the deletion.
 */
export class OrganizationDeletion1796400000000 implements MigrationInterface {
  name = "OrganizationDeletion1796400000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "billing"."organization_deletion_states" (
        "organizationId" character varying NOT NULL,
        "deletionId" uuid NOT NULL,
        "frozenAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "closedAt" TIMESTAMP WITH TIME ZONE,
        "purgedAt" TIMESTAMP WITH TIME ZONE,
        "stripeCustomerIds" text array NOT NULL DEFAULT '{}',
        "stripeSubscriptionIds" text array NOT NULL DEFAULT '{}',
        "handledPaymentRefs" text array NOT NULL DEFAULT '{}',
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_organization_deletion_states" PRIMARY KEY ("organizationId")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_org_deletion_states_customers"
        ON "billing"."organization_deletion_states" USING GIN ("stripeCustomerIds")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_org_deletion_states_subscriptions"
        ON "billing"."organization_deletion_states" USING GIN ("stripeSubscriptionIds")
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "billing"."deleted_org_refunds" (
        "paymentIntentId" character varying NOT NULL,
        "organizationId" character varying NOT NULL,
        "status" character varying NOT NULL DEFAULT 'pending',
        "refundId" character varying,
        "reason" character varying NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_deleted_org_refunds" PRIMARY KEY ("paymentIntentId")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "billing"."deleted_org_refunds"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "billing"."organization_deletion_states"`,
    );
  }
}
