# Keep credentials out of model history

If you put a password in a prompt, it’s already in the conversation before the browser opens. Keep the sign-in step in your application. Give the model a name for the account and return only the outcome it needs.

## Example

An agent reading a weekly report only needs to know whether sign-in succeeded.

| Step | What the model sees |
| --- | --- |
| Task | “Read the weekly report using the reporting account.” |
| Sign-in request | `{"action":"sign_in","account":"reporting"}` |
| Result | `{"status":"signed_in"}` or `{"status":"needs_user"}` |

Here, `sign_in` is a tool you define in your application. The account name identifies an approved sign-in flow. It grants no access by itself.

Your application decides which accounts the user may use, which site may receive each credential, and which fields to fill. If the destination or form is unexpected, stop and ask the user to take over. Keep the actual values in your application’s secret store. Rotating a password then requires no prompt changes.

## What can still appear in a snapshot?

[BrowserClaw snapshots](./api.md#snapshot-core-feature) show `[redacted]` for values in recognized password, one-time-code and card fields. BrowserClaw also checks labels and refs for copies of these values, including text split across elements. The same text can still appear elsewhere on the page. For example, an error message might repeat a value the user entered.

Once the report loads, use `page.snapshot({ root: reportRef })` to capture just the report container. Check its contents before sharing them with the model.

Keep sign-in screenshots, raw errors and form values out of the conversation and logs. On failure, return a short status such as `needs_user`.
