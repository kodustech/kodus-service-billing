import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from "typeorm";

/**
 * Billing's side of a Kodus organization deletion. It exists from the freeze
 * on: checkouts, credit purchases, auto top-ups and debits refuse the
 * organization. After the purge it is the tombstone the Stripe webhook
 * reads first, so a late or resent event of a deleted organization changes
 * nothing. It holds ids only, no personal data.
 */
@Entity("organization_deletion_states")
export class OrganizationDeletionState {
  @PrimaryColumn()
  organizationId: string;

  @Column({ type: "uuid" })
  deletionId: string;

  @Column({ type: "timestamptz" })
  frozenAt: Date;

  @Column({ type: "timestamptz", nullable: true })
  closedAt: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  purgedAt: Date | null;

  /** Stripe ids that name the organization in events after the purge. */
  @Column({ type: "text", array: true, default: () => "'{}'" })
  stripeCustomerIds: string[];

  @Column({ type: "text", array: true, default: () => "'{}'" })
  stripeSubscriptionIds: string[];

  /** Checkout sessions and payment intents already recorded before the purge. */
  @Column({ type: "text", array: true, default: () => "'{}'" })
  handledPaymentRefs: string[];

  @CreateDateColumn({ type: "timestamptz" })
  createdAt: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt: Date;
}
