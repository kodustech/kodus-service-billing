import { Column, CreateDateColumn, Entity, PrimaryColumn } from "typeorm";

/**
 * A charge taken from a deleting or deleted organization after its owner
 * confirmed the deletion, refunded exactly once. The row is written before
 * Stripe is called, so a lost refund response is found again on retry.
 */
@Entity("deleted_org_refunds")
export class DeletedOrganizationRefund {
  @PrimaryColumn()
  paymentIntentId: string;

  @Column()
  organizationId: string;

  @Column({ type: "varchar", default: "pending" })
  status: "pending" | "refunded";

  @Column({ type: "varchar", nullable: true })
  refundId: string | null;

  @Column({ type: "varchar" })
  reason: string;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt: Date;
}
