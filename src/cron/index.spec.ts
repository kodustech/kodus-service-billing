const schedule = jest.fn();
const resume = jest.fn();
const findTrials = jest.fn();
const findTrialEnds = jest.fn();
const notify = jest.fn();
jest.mock("node-cron", () => ({ __esModule: true, default: { schedule } }));
jest.mock("../services/AutoTopUpService", () => ({
  AutoTopUpService: {
    resumeCappedWallets: (...args: unknown[]) => resume(...args),
  },
}));
jest.mock("../services/OrganizationLicenseService", () => ({
  OrganizationLicenseService: {
    findTrialsExpiringInWindow: (...args: unknown[]) => findTrials(...args),
    findTrialEndsForOrganizations: (...args: unknown[]) =>
      findTrialEnds(...args),
  },
}));
jest.mock("../services/KodusNotificationClient", () => ({
  KodusNotificationClient: {
    notifyTrialExpiring: (...args: unknown[]) => notify(...args),
  },
}));

describe("monthly auto top-up resumption schedule", () => {
  let tick: () => Promise<void>;
  beforeAll(() => {
    require("./index");
    const registration = schedule.mock.calls.find(
      ([expression]) => expression === "*/5 * * * *",
    );
    expect(registration?.[2]).toEqual({ timezone: "UTC", noOverlap: true });
    tick = registration![1];
  });
  beforeEach(() => resume.mockReset());

  it("checks capped wallets without waiting for another review", async () => {
    resume.mockResolvedValue(undefined);
    await tick();
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("contains failures so the next scheduled attempt can run", async () => {
    const log = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const failure = Object.assign(new Error("database unavailable"), {
        config: { headers: { Authorization: "secret-test" } },
      });
      resume.mockRejectedValueOnce(failure);
      await expect(tick()).resolves.toBeUndefined();
      resume.mockResolvedValueOnce(undefined);
      await tick();
      expect(resume).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(
        "Auto top-up monthly-limit sweep failed",
        { message: "database unavailable" },
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-test");
    } finally {
      log.mockRestore();
    }
  });
});

describe("trial expiring reminder sweep", () => {
  let sweep: () => Promise<void>;
  type Row = {
    organizationId: string;
    teamId: string;
    trialEnd: Date | null;
    subscriptionStatus?: string;
    planType?: string;
  };
  // Every row of the database, any status, in or out of today's windows.
  let allTrials: Row[];
  // Rows each window returns, by daysAhead.
  let windows: Record<number, Row[]>;
  const at = (iso: string) => new Date(iso);
  const row = (
    organizationId: string,
    teamId: string,
    trialEnd: string | null,
    subscriptionStatus = "trial",
    planType = "teams_byok",
  ): Row => ({
    organizationId,
    teamId,
    trialEnd: trialEnd ? at(trialEnd) : null,
    subscriptionStatus,
    planType,
  });
  // A trial that ran out: migrateToFreePlan sets active + free_byok.
  const migrated = (organizationId: string, teamId: string, trialEnd: string) =>
    row(organizationId, teamId, trialEnd, "active", "free_byok");
  // A team that upgraded to paid during its trial keeps its trialEnd.
  const paid = (organizationId: string, teamId: string, trialEnd: string) =>
    row(organizationId, teamId, trialEnd, "active", "teams_byok");

  beforeAll(() => {
    // clearMocks dropped the registrations made by the first require.
    jest.isolateModules(() => require("./index"));
    const registration = schedule.mock.calls.find(
      ([expression]) => expression === "0 12 * * *",
    );
    sweep = registration![1];
  });

  beforeEach(() => {
    findTrials.mockReset();
    findTrialEnds.mockReset();
    notify.mockReset();
    allTrials = [];
    windows = { 7: [], 1: [] };
    findTrials.mockImplementation(async (daysAhead: number) => windows[daysAhead] ?? []);
    findTrialEnds.mockImplementation(
      async (organizationIds: string[], upTo: Date) =>
        allTrials.filter(
          (trial) =>
            organizationIds.includes(trial.organizationId) &&
            trial.trialEnd &&
            trial.trialEnd <= upTo,
        ),
    );
    notify.mockResolvedValue(undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const inWindow = (daysAhead: number, ...rows: Row[]) => {
    windows[daysAhead].push(...rows);
    allTrials.push(...rows);
  };
  const notifiedFor = () =>
    notify.mock.calls.map(([input]) => ({
      organizationId: input.organizationId,
      teamId: input.teamId,
      trialEndsAt: input.trialEndsAt,
      daysRemaining: input.daysRemaining,
    }));

  it("sends one reminder for an organization with three trial teams, about the earliest trial", async () => {
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-b", "2027-01-01T13:00:00.000Z"),
      row("org-1", "team-c", "2027-01-01T18:00:00.000Z"),
    );
    await sweep();
    expect(notifiedFor()).toEqual([
      {
        organizationId: "org-1",
        teamId: "team-b",
        trialEndsAt: "2027-01-01T13:00:00.000Z",
        daysRemaining: 7,
      },
    ]);
  });

  it("sends one reminder per organization", async () => {
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-2", "team-x", "2027-01-01T16:00:00.000Z"),
      row("org-1", "team-b", "2027-01-01T15:00:00.000Z"),
    );
    await sweep();
    expect(notifiedFor().map((call) => call.organizationId).sort()).toEqual([
      "org-1",
      "org-2",
    ]);
  });

  it("skips rows without trialEnd", async () => {
    inWindow(
      7,
      row("org-1", "team-a", null),
      row("org-2", "team-x", null),
      row("org-2", "team-y", "2027-01-01T16:00:00.000Z"),
    );
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-2", teamId: "team-y" }),
    ]);
  });

  it("still notifies the next organization when one callback fails", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-2", "team-x", "2027-01-01T16:00:00.000Z"),
    );
    notify.mockRejectedValueOnce(new Error("kodus-ai down"));
    await expect(sweep()).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0].organizationId).toBe("org-2");
    expect(JSON.stringify(log.mock.calls)).toContain("org-1");
  });

  it("groups the 7-day and 1-day passes independently", async () => {
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-b", "2027-01-01T15:00:00.000Z"),
    );
    inWindow(
      1,
      row("org-2", "team-x", "2026-12-26T15:00:00.000Z"),
      row("org-2", "team-y", "2026-12-26T16:00:00.000Z"),
    );
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-1", daysRemaining: 7 }),
      expect.objectContaining({ organizationId: "org-2", teamId: "team-x", daysRemaining: 1 }),
    ]);
  });

  it("skips an organization whose other team's trial ends earlier, outside the window", async () => {
    inWindow(7, row("org-1", "team-a", "2027-01-01T15:00:00.000Z"));
    allTrials.push(row("org-1", "team-b", "2026-12-28T15:00:00.000Z"));
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it("skips an organization whose other team's trial already ended but is still TRIAL", async () => {
    inWindow(7, row("org-1", "team-a", "2027-01-01T15:00:00.000Z"));
    allTrials.push(row("org-1", "team-b", "2026-12-26T10:00:00.000Z"));
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not remind again the next day for a team ending a day after the first", async () => {
    // Today: team A is in the 7-day window, team B ends a day later.
    inWindow(7, row("org-1", "team-a", "2027-01-01T15:00:00.000Z"));
    allTrials.push(row("org-1", "team-b", "2027-01-02T15:00:00.000Z"));
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-1", teamId: "team-a" }),
    ]);

    // Tomorrow: team B reaches the 7-day window, team A still ends first.
    notify.mockClear();
    windows = { 7: [allTrials[1]], 1: [] };
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it("skips the later team when the earlier team's trial was already migrated off TRIAL", async () => {
    // Team A ended 3 days before team B and the 2-hourly cron migrated it.
    inWindow(1, row("org-1", "team-b", "2026-12-28T15:00:00.000Z"));
    allTrials.push(migrated("org-1", "team-a", "2026-12-25T15:00:00.000Z"));
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it("skips the later team when the earlier row ends exactly 8 days before", async () => {
    inWindow(7, row("org-1", "team-b", "2027-01-01T15:00:00.000Z"));
    allTrials.push(migrated("org-1", "team-a", "2026-12-24T15:00:00.000Z"));
    await sweep();
    expect(notify).not.toHaveBeenCalled();
  });

  it("reminds when the earlier row ended more than 8 days before", async () => {
    inWindow(7, row("org-1", "team-b", "2027-01-01T15:00:00.000Z"));
    allTrials.push(migrated("org-1", "team-a", "2026-12-24T14:59:59.000Z"));
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-1", teamId: "team-b" }),
    ]);
  });

  it("reminds when another team is paid with an old trialEnd", async () => {
    inWindow(7, row("org-1", "team-b", "2027-01-01T15:00:00.000Z"));
    allTrials.push(paid("org-1", "team-a", "2026-06-01T15:00:00.000Z"));
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-1", teamId: "team-b" }),
    ]);
  });

  describe("a team that upgraded to paid during its trial", () => {
    // Today is 2026-12-28 in these dates: paid team A ends in 10 days,
    // trial team B in 12. A's row must not anchor B's group.
    const teamA = paid("org-1", "team-a", "2027-01-07T15:00:00.000Z");
    const teamB = row("org-1", "team-b", "2027-01-09T15:00:00.000Z");

    it.each([7, 1])("does not silence a trial team at %i days", async (daysAhead) => {
      allTrials.push(teamA, teamB);
      windows[daysAhead].push(teamB);
      await sweep();
      expect(notifiedFor()).toEqual([
        expect.objectContaining({ organizationId: "org-1", teamId: "team-b", daysRemaining: daysAhead }),
      ]);
    });

    it.each(["canceled", "payment_failed", "expired"])(
      "does not count a paid row that is %s",
      async (subscriptionStatus) => {
        allTrials.push(row("org-1", "team-a", "2027-01-01T10:00:00.000Z", subscriptionStatus, "teams_managed"));
        inWindow(7, row("org-1", "team-b", "2027-01-01T15:00:00.000Z"));
        await sweep();
        expect(notifiedFor()).toEqual([
          expect.objectContaining({ organizationId: "org-1", teamId: "team-b" }),
        ]);
      },
    );
  });

  it("asks for rows of any status up to the latest window row", async () => {
    inWindow(7, row("org-1", "team-a", "2027-01-01T15:00:00.000Z"));
    inWindow(7, row("org-2", "team-x", "2027-01-01T20:00:00.000Z"));
    inWindow(7, row("org-1", "team-b", "2027-01-01T18:00:00.000Z"));
    await sweep();
    expect(findTrialEnds).toHaveBeenCalledWith(
      ["org-1", "org-2"],
      at("2027-01-01T20:00:00.000Z"),
    );
  });

  describe("trial groups anchored on the earliest trial", () => {
    // Teams ending on days 10, 17, 24 and 31 (trial or migrated): anchors are
    // day 10 and day 24, so only those two send reminders.
    const day = (n: number) =>
      new Date(Date.UTC(2027, 0, n, 15)).toISOString();
    const teams = [
      migrated("org-1", "team-a", day(10)),
      migrated("org-1", "team-b", day(17)),
      row("org-1", "team-c", day(24)),
      row("org-1", "team-d", day(31)),
    ];
    const sweepWith = async (inWindowIndex: number) => {
      notify.mockClear();
      allTrials = [...teams];
      windows = { 7: [teams[inWindowIndex]], 1: [] };
      await sweep();
      return notifiedFor().map((call) => call.teamId);
    };

    it("reminds for day 10 and day 24, not for day 17 or day 31", async () => {
      expect(await sweepWith(0)).toEqual(["team-a"]);
      expect(await sweepWith(1)).toEqual([]);
      expect(await sweepWith(2)).toEqual(["team-c"]);
      expect(await sweepWith(3)).toEqual([]);
    });
  });

  it("reminds for a later row of the window that anchors a new group", async () => {
    // Anchor on 12-25; team B (01-01 15:00) is within 8 days of it, team C
    // (01-02 16:00) is more than 8 days after it, both in today's window.
    allTrials.push(migrated("org-1", "team-a", "2026-12-25T15:00:00.000Z"));
    inWindow(
      7,
      row("org-1", "team-b", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-c", "2027-01-02T16:00:00.000Z"),
    );
    await sweep();
    expect(notifiedFor()).toEqual([
      expect.objectContaining({ organizationId: "org-1", teamId: "team-c" }),
    ]);
  });

  it("sends one reminder when two teams share the earliest trialEnd", async () => {
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-b", "2027-01-01T15:00:00.000Z"),
    );
    await sweep();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("logs one summary line per pass without customer data", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    inWindow(
      7,
      row("org-1", "team-a", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-b", "2027-01-01T15:00:00.000Z"),
      row("org-1", "team-c", "2027-01-01T15:00:00.000Z"),
    );
    await sweep();
    expect(log).toHaveBeenCalledWith("Trial expiring sweep", {
      daysAhead: 7,
      rowsFound: 3,
      organizationsNotified: 1,
    });
    expect(log).toHaveBeenCalledWith("Trial expiring sweep", {
      daysAhead: 1,
      rowsFound: 0,
      organizationsNotified: 0,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("org-1");
  });
});
