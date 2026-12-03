import Stripe from "stripe";
import "dotenv/config";

import { AutoTopUpService } from "./AutoTopUpService";
import { OrganizationDeletionService } from "./OrganizationDeletionService";
import { typeOrmDeletionStore } from "./TypeOrmDeletionStore";

/**
 * The one deletion service of this process: the deletion routes drive it,
 * and the checkouts, credit purchases, auto top-ups, debits and the Stripe
 * webhook ask it before acting for an organization.
 */
export const organizationDeletion = new OrganizationDeletionService(
  new Stripe(process.env.STRIPE_SECRET_KEY || ""),
  typeOrmDeletionStore,
  {
    // A replay of the attempt the license holds: same key, same request.
    settle: async (licenseId) => {
      const outcome = await AutoTopUpService.charge(licenseId);
      console.log(
        JSON.stringify({
          message: "organization_deletion_topup_settled",
          licenseId,
          charged: outcome.charged,
          reason: "reason" in outcome ? outcome.reason : undefined,
        }),
      );
    },
  },
);
