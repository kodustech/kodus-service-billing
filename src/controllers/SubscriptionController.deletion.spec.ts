import "reflect-metadata";

jest.mock("../services/organizationDeletion", () => ({
  organizationDeletion: {},
}));
jest.mock("../services/OrganizationLicenseService", () => ({
  OrganizationLicenseService: {},
}));
jest.mock("../services/ConnectionLicenseService", () => ({
  ConnectionLicenseService: {},
}));
jest.mock("../services/PlanCatalogService", () => ({ PlanCatalogService: {} }));
jest.mock("../services/StripeService", () => {
  const { OrganizationDeletingError } = jest.requireActual(
    "../services/OrganizationDeletionService",
  );
  const refuse = jest.fn(async () => {
    throw new OrganizationDeletingError();
  });
  return {
    CheckoutRetryError: class CheckoutRetryError extends Error {},
    StripeService: {
      createCheckoutSession: refuse,
      createCreditCheckoutSession: refuse,
      createCreditSetupSession: refuse,
    },
  };
});
jest.mock("../services/CreditService", () => {
  const { OrganizationDeletingError } = jest.requireActual(
    "../services/OrganizationDeletionService",
  );
  return {
    CreditService: {
      validatePurchaseAmount: (n: number) => n,
      quote: () => ({}),
      debit: jest.fn(async () => {
        throw new OrganizationDeletingError();
      }),
    },
  };
});
jest.mock("../services/AutoTopUpService", () => ({
  PendingAutoTopUpError: class PendingAutoTopUpError extends Error {},
  AutoTopUpService: {
    updateSettings: jest.fn(async () => ({
      ok: false,
      code: "ORGANIZATION_DELETING",
    })),
  },
}));

import { SubscriptionController } from "./SubscriptionController";

const response = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

/** Every purchase or debit route answers 409 for an organization being deleted. */
describe("SubscriptionController and an organization being deleted", () => {
  const errors = jest
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  afterAll(() => errors.mockRestore());

  const body = {
    organizationId: "org-deleting",
    teamId: "team-1",
    quantity: 2,
    creditUsd: 50,
    enabled: true,
    amountUsd: 50,
    entries: [{ usageKey: "u-1", amountUsd: 1 }],
  };

  it.each([
    "createCheckoutSession",
    "createCreditCheckout",
    "createCreditPaymentMethodCheckout",
    "updateAutoTopUp",
    "debitCredits",
  ] as const)("%s answers 409 ORGANIZATION_DELETING", async (handler) => {
    const res = response();

    await SubscriptionController[handler]({ body } as any, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: "ORGANIZATION_DELETING" }),
    );
  });
});
