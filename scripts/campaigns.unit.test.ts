// Issue #160: the pure rules of a campaign (worker/kernel/campaign-rules.ts,
// docs/kernel.md section 26). The kernel paths are scripts/campaigns.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CampaignInputError, classify, daysToSend, readCampaignMessage, renderFor } from "../worker/kernel/campaign-rules.ts";

const BUSINESS = { name: "Nail Studio", address: "1 Main St, Example City" };

describe("campaign message rules", () => {
  test("only the kernel's blanks, with defaults", () => {
    const t = readCampaignMessage({ subject: "News from {{ business.name }}", body: "Hi {{ contact.firstName | there }}, see you at {{ business.address }}." }, "email");
    assert.deepEqual(renderFor(t, "Sample Person", BUSINESS), {
      subject: "News from Nail Studio",
      body: "Hi Sample, see you at 1 Main St, Example City.",
      vars: [
        { tag: "business.name", name: "business.name", value: "Nail Studio", source: "business" },
        { tag: "contact.firstName|there", name: "contact.firstName", value: "Sample", source: "contact" },
        { tag: "business.address", name: "business.address", value: "1 Main St, Example City", source: "business" },
      ],
    });
    assert.equal(renderFor(t, null, BUSINESS).body, "Hi there, see you at 1 Main St, Example City.");
  });

  test("a blank with no default and no value refuses that recipient only", () => {
    const t = readCampaignMessage({ body: "Hi {{ contact.firstName }}" }, "email");
    assert.throws(() => renderFor(t, null, BUSINESS), /no name/);
    assert.equal(renderFor(t, "Sample", BUSINESS).body, "Hi Sample");
  });

  test("refusals: plugin text, broken placeholders, sizes, subjects", () => {
    for (const [input, channel, why] of [
      [{ body: "{{ values.offer }}" }, "email", /cannot be used in a campaign/],
      [{ body: "{{ contact.fields.shade }}" }, "email", /cannot be used in a campaign/],
      [{ body: "{{ contact.firstName" }, "email", /not used/],
      [{ body: "" }, "email", /1 to 10000/],
      [{ body: "x".repeat(10_001) }, "email", /1 to 10000/],
      [{ body: "Hi", subject: "a\nb" }, "email", /one line/],
      [{ body: "Hi", subject: "s".repeat(201) }, "email", /at most 200/],
      [{ body: "Hi", subject: "Hello" }, "sms", /no subject/],
    ] as const) {
      assert.throws(
        () => readCampaignMessage(input, channel),
        (err: unknown) => err instanceof CampaignInputError && err.status === 400 && why.test(err.message),
        JSON.stringify(input),
      );
    }
    assert.deepEqual(readCampaignMessage({ body: "Hi", subject: "" }, "sms"), { body: "Hi" }, "an empty subject is none");
  });
});

test("days the daily limit spreads a campaign over", () => {
  assert.equal(daysToSend(1, 1000), 1);
  assert.equal(daysToSend(1000, 1000), 1);
  assert.equal(daysToSend(1001, 1000), 2);
  assert.equal(daysToSend(2000, 300), 7);
});

test("what a failed send means for the campaign", () => {
  assert.equal(classify("no consent for marketing email (withdrawn); nothing was sent"), "skip");
  assert.equal(classify("the address is on the suppression list (complaint); nothing was sent"), "skip");
  assert.equal(classify("the number is not in full international form; nothing was sent"), "skip");
  assert.equal(classify("Cloudflare Email Service refused the message (E_RATE_LIMIT_EXCEEDED); nothing was sent"), "wait");
  assert.equal(classify("Cloudflare Email Service refused the message (E_DAILY_LIMIT_EXCEEDED); nothing was sent"), "wait");
  assert.equal(classify("no email channel is configured; nothing was sent"), "stop");
  assert.equal(classify("no sender address is set; nothing was sent"), "stop");
  assert.equal(classify("the business name or address changed after this was approved; nothing was sent"), "stop");
  assert.equal(classify("Cloudflare Email Service refused the message (E_SENDER_NOT_VERIFIED); nothing was sent"), "stop");
  // Provider plugins (issue #155): refusals that hit every recipient alike.
  for (const e of ["the text message provider does not report STOP replies; nothing was sent", "provider example-sms cannot carry marketing text messages (no STOP replies); nothing was sent", "the business name changed after this was approved; nothing was sent", "no opt-out line was approved with this marketing text message; nothing was sent"]) assert.equal(classify(e), "stop", e);
  assert.equal(classify("the sms provider example-sms is not installed or no longer serves sms; nothing was sent"), "stop");
  assert.equal(classify("no sender is set for provider example-sms; nothing was sent"), "stop");
  assert.equal(classify("credential api-key of provider example-sms is not connected; nothing was sent"), "stop");
  assert.equal(classify("provider example-sms's request is not allowed by its manifest; nothing was sent"), "stop");
  // It may have gone: never sent again (issue #164's rule).
  assert.equal(classify("provider example-sms did not answer within 30 seconds; it may have been sent"), "unknown");
  assert.equal(classify("provider example-sms could not be reached; it may not have been sent"), "unknown");
  assert.equal(classify("provider example-sms answered 503 (unavailable); it may not have been sent"), "unknown");
  assert.equal(classify("provider example-sms answered 201 without a message id at message.id"), "unknown");
  assert.equal(classify("provider example-sms answered 402 (account); nothing was sent"), "stop");
  assert.equal(classify("provider example-sms answered 400 (address); nothing was sent"), "fail");
  assert.equal(classify("the test channel refused the message"), "fail");
  assert.equal(classify("Cloudflare Email Service refused the message (E_RECIPIENT_SUPPRESSED); nothing was sent"), "fail");
});
