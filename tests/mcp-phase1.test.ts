import { describe, expect, it, vi } from "vitest";
import { MemoryAuditSink } from "../src/core/audit.js";
import type { ActorContext } from "../src/core/types.js";
import { Phase1Operations } from "../src/mcp/phase1.js";
import type {
  Company,
  Contact,
  ContactSearch,
  CrmPort,
  Deal,
  Task,
} from "../src/ports/crm.js";

class FakeCrm implements CrmPort {
  lastWorkspaceId: string | null = null;

  async searchContacts(workspaceId: string, _input: ContactSearch): Promise<Contact[]> {
    this.lastWorkspaceId = workspaceId;
    return [{
      id: "contact-1",
      workspaceId,
      firstName: "Test",
      lastName: "Contact",
      status: "lead",
      tags: [],
    }];
  }

  async getContact(_workspaceId: string, _contactId: string): Promise<Contact | null> { return null; }

  async createContact(
    workspaceId: string,
    input: Omit<Contact, "id" | "workspaceId">,
  ): Promise<Contact> {
    return { id: "contact-2", workspaceId, ...input };
  }

  async updateContact(
    workspaceId: string,
    contactId: string,
    patch: Partial<Omit<Contact, "id" | "workspaceId">>,
  ): Promise<Contact> {
    return {
      id: contactId,
      workspaceId,
      firstName: patch.firstName ?? "Test",
      lastName: patch.lastName ?? "Contact",
      status: patch.status ?? "lead",
      tags: patch.tags ?? [],
      ...(patch.email !== undefined ? { email: patch.email } : {}),
      ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
    };
  }

  async listCompanies(): Promise<Company[]> { return []; }
  async listDeals(): Promise<Deal[]> { return []; }

  async createTask(
    workspaceId: string,
    input: Omit<Task, "id" | "workspaceId">,
  ): Promise<Task> {
    return { id: "task-1", workspaceId, ...input };
  }
}

const human: ActorContext = {
  actorId: "actor-1",
  agencyId: "agency-1",
  workspaceId: "workspace-allowed",
  roles: ["admin"],
  assuranceLevel: "aal2",
  source: "human",
  requestId: "request-1",
};

describe("Phase 1 MCP operations", () => {
  it("passes only the authenticated workspace to the CRM adapter", async () => {
    const crm = new FakeCrm();
    const operations = new Phase1Operations({
      audit: new MemoryAuditSink(),
      resolveContext: async () => human,
      resolveCrm: async () => crm,
    });

    const contacts = await operations.searchContacts({ query: "Test" });

    expect(contacts).toHaveLength(1);
    expect(crm.lastWorkspaceId).toBe("workspace-allowed");
  });

  it("denies an undelegated agent before resolving the CRM adapter", async () => {
    let adapterResolved = false;

    const operations = new Phase1Operations({
      audit: new MemoryAuditSink(),
      resolveContext: async () => ({
        ...human,
        source: "agent",
        delegatedPermissions: [],
      }),
      resolveCrm: async () => {
        adapterResolved = true;
        return new FakeCrm();
      },
    });

    await expect(operations.searchContacts({})).rejects.toThrow(/not been delegated/i);
    expect(adapterResolved).toBe(false);
  });
});

describe("Client fulfillment drafts", () => {
  const transcript = "The client needs video coverage for a fundraising event in Tampa.";
  const input = {
    contactId: "contact-1",
    scenario: "missed_appointment" as const,
    transcript,
  };
  const recoveryDraft = {
    brief: "Fundraising event coverage",
    evidence: [transcript],
    openQuestions: ["What is the confirmed event date?"],
    previewAsset: {
      headline: "A video plan for your fundraiser",
      body: "Discuss the event program and planned fundraising highlights.",
      callToAction: "Pick another time",
    },
    rescheduleEmail: { subject: "Another time to connect?", body: "Let's discuss your event." },
    appointmentSetterBrief: "Confirm the event date and preferred call time.",
    workflowSteps: ["Wait for an approved reschedule message."],
  };

  function setup(workspaceId: string, context = human, evidence = [transcript]) {
    const crm = new FakeCrm();
    const contactLookup = vi.spyOn(crm, "getContact").mockResolvedValue({
      id: input.contactId,
      workspaceId,
      firstName: "Test",
      lastName: "Contact",
      status: "lead",
      tags: [],
    });
    const generate = vi.fn(async () => ({ ...recoveryDraft, evidence }));
    const audit = new MemoryAuditSink();
    const operations = new Phase1Operations({
      audit,
      resolveContext: async () => context,
      resolveCrm: async () => crm,
      fulfillmentGenerator: { generate },
    });
    return { operations, contactLookup, generate, audit };
  }

  it("returns a scoped draft and supplies only the scenario and transcript to the model", async () => {
    const { operations, contactLookup, generate } = setup(human.workspaceId);

    await expect(operations.draftFulfillment(input)).resolves.toMatchObject({
      contactId: input.contactId,
      workspaceId: human.workspaceId,
      scenario: input.scenario,
      status: "draft",
      draft: recoveryDraft,
    });
    expect(contactLookup).toHaveBeenCalledWith(human.workspaceId, input.contactId);
    expect(generate).toHaveBeenCalledExactlyOnceWith({ scenario: input.scenario, transcript });
  });

  it("rejects a contact from another workspace before invoking the model", async () => {
    const { operations, generate } = setup("another-workspace");
    await expect(operations.draftFulfillment(input)).rejects.toThrow(/unavailable/);
    expect(generate).not.toHaveBeenCalled();
  });

  it("requires step-up authentication before transferring a transcript", async () => {
    const { operations, contactLookup, generate } = setup(human.workspaceId, {
      ...human,
      assuranceLevel: "aal1",
    });
    await expect(operations.draftFulfillment(input)).rejects.toThrow(/AAL2/);
    expect(contactLookup).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects draft evidence absent from the source transcript", async () => {
    const { operations } = setup(human.workspaceId, human, ["The client approved an ad budget."]);
    await expect(operations.draftFulfillment(input)).rejects.toThrow(/unverified transcript excerpts/);
  });

  it("requires the onboarding package when the scenario is client onboarding", async () => {
    const { operations } = setup(human.workspaceId);
    await expect(operations.draftFulfillment({
      ...input,
      scenario: "client_onboarding",
    })).rejects.toThrow(/required format/);
  });
});
