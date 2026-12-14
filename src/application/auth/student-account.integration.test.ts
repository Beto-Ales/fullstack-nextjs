import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVerifiedTestClient } from "@/src/test-support/postgres-test-db";

describe("student account creation (postgres)", () => {
  let client: Awaited<ReturnType<typeof createVerifiedTestClient>>;
  let createStudentAccount: typeof import("./auth-service").createStudentAccount;
  const actor = { role: "SUPER_ADMIN" } as const;
  const input = {
    firstName: "Cuenta",
    lastName: "Sintética",
    email: "student-account-test@example.com",
    password: "synthetic-test-password",
  };

  beforeAll(async () => {
    client = await createVerifiedTestClient();
    ({ createStudentAccount } = await import("./auth-service"));
  });

  afterAll(async () => {
    await client?.end();
  });

  async function expectNoAccount() {
    expect((await client.query("select id from users where email_normalized = $1", [input.email])).rowCount).toBe(0);
  }

  it.each(["firstName", "lastName", "email", "password"] as const)("rejects a missing %s in the server service", async (field) => {
    const payload: Partial<typeof input> = { ...input };
    delete payload[field];
    await expect(createStudentAccount(actor, payload)).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: [field] })]),
    });
    await expectNoAccount();
  });

  it("rolls back the user when inserting the associated profile fails", async () => {
    await client.query("alter table student_profiles add constraint test_reject_profile_insert check (false) not valid");
    try {
      await expect(createStudentAccount(actor, input)).rejects.toMatchObject({
        cause: { code: "23514", constraint: "test_reject_profile_insert" },
      });
      await expectNoAccount();
    } finally {
      await client.query("alter table student_profiles drop constraint test_reject_profile_insert");
    }
  });
});
