import "reflect-metadata";

/**
 * From the freeze on, a deleting organization can start no purchase here,
 * and every Stripe event passes the deletion service before the normal
 * handlers: it refunds what was paid after the freeze and acks what a
 * purged organization still receives.
 */
const stripeCalls: string[] = [];

jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: jest.fn(async () => {
          stripeCalls.push("checkout.create");
          return { url: "https://checkout.stripe.com/c/pay/cs_test_1" };
        }),
      },
    },
    customers: {
      create: jest.fn(async () => ({ id: "cus_1" })),
      retrieve: jest.fn(async () => ({ id: "cus_1", currency: "usd" })),
    },
  })),
);
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: {
    findOne: jest.fn(async () => ({
      id: "lic-1",
      organizationId: "org-1",
      teamId: "team-1",
      stripeCustomerId: "cus_1",
    })),
    save: jest.fn(),
  },
}));
jest.mock("../repositories/ConnectionLicenseRepository", () => ({
  ConnectionLicenseRepository: {
    findOne: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
  },
}));
jest.mock("./ConnectionLicenseService", () => ({
  ConnectionLicenseService: { resolve: jest.fn(async () => null) },
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
jest.mock("./KodusNotificationClient", () => ({
  KodusNotificationClient: {
    notifyPlanChanged: jest.fn(async () => undefined),
    notifyPaymentFailed: jest.fn(async () => undefined),
  },
}));
jest.mock("./CreditService", () => ({ CreditService: {} }));
jest.mock("./AutoTopUpService", () => ({ AutoTopUpService: {} }));
jest.mock("./organizationDeletion", () => {
  const { OrganizationDeletingError } = jest.requireActual(
    "./OrganizationDeletionService",
  );
  return {
    organizationDeletion: {
      assertNotFrozen: jest.fn(async (organizationId: string) => {
        if (organizationId === "org-deleting")
          throw new OrganizationDeletingError();
      }),
      interceptWebhook: jest.fn(async () => false),
    },
  };
});

import { OrganizationLicenseRepository } from "../repositories/OrganizationLicenseRepository";
import { ConnectionLicenseService } from "./ConnectionLicenseService";
import { OrganizationDeletingError } from "./OrganizationDeletionService";
import { organizationDeletion } from "./organizationDeletion";
import { StripeService } from "./StripeService";

describe("StripeService and an organization being deleted", () => {
  beforeAll(() => {
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    process.env.STRIPE_CREDITS_PRICE_ID = "price_credits";
  });
  beforeEach(() => {
    stripeCalls.length = 0;
  });

  it("refuses a plan checkout before resolving a licence or calling Stripe", async () => {
    await expect(
      StripeService.createCheckoutSession("org-deleting", 2, "team-1"),
    ).rejects.toBeInstanceOf(OrganizationDeletingError);
    expect(ConnectionLicenseService.resolve).not.toHaveBeenCalled();
    expect(stripeCalls).toEqual([]);
  });

  it("refuses a credit pack checkout and a card setup", async () => {
    await expect(
      StripeService.createCreditCheckoutSession("org-deleting", "team-1", 50),
    ).rejects.toBeInstanceOf(OrganizationDeletingError);
    await expect(
      StripeService.createCreditSetupSession("org-deleting", "team-1"),
    ).rejects.toBeInstanceOf(OrganizationDeletingError);
    expect(OrganizationLicenseRepository.findOne).not.toHaveBeenCalled();
    expect(stripeCalls).toEqual([]);
  });

  describe("webhook", () => {
    const event = {
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", metadata: { organizationId: "org-1" } } },
    } as any;

    it("stops at the deletion service when it handled the event", async () => {
      (
        organizationDeletion.interceptWebhook as jest.Mock
      ).mockResolvedValueOnce(true);
      const normal = jest
        .spyOn(StripeService as any, "handleCheckoutSessionCompleted")
        .mockResolvedValue(undefined);

      await StripeService.handleWebhookEvent(event);

      expect(organizationDeletion.interceptWebhook).toHaveBeenCalledWith(event);
      expect(normal).not.toHaveBeenCalled();
      normal.mockRestore();
    });

    it("runs the normal handlers for every other organization", async () => {
      const normal = jest
        .spyOn(StripeService as any, "handleCheckoutSessionCompleted")
        .mockResolvedValue(undefined);

      await StripeService.handleWebhookEvent(event);

      expect(normal).toHaveBeenCalledWith(event.data.object);
      normal.mockRestore();
    });

    it("fails the delivery when a refund failed, so Stripe redelivers it", async () => {
      (
        organizationDeletion.interceptWebhook as jest.Mock
      ).mockRejectedValueOnce(new Error("refund failed"));
      await expect(StripeService.handleWebhookEvent(event)).rejects.toThrow(
        "refund failed",
      );
    });
  });
});
