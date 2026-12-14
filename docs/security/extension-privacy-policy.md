# ApplyShortly Form Assistant privacy disclosure

For the hosted service, see the published [Privacy](https://applyshortly.com/privacy) and
[Terms](https://applyshortly.com/terms). This disclosure covers extension version 0.4.4.

## Scope and contact

ApplyShortly Form Assistant helps you fill job application forms from your ApplyShortly profile and
saved answers. It submits an application only when you choose Auto submit (in the extension, or
by clicking Apply for that job in ApplyShortly), and then only by clicking the employer's own
Submit button after a countdown you can cancel. Otherwise you review
the form and click the employer's Submit button. This policy describes the extension connecting to `https://applyshortly.com`.
For that hosted service, privacy questions go to `admin@applyshortly.com`. If you use another
ApplyShortly server, its operator controls the server-side processing and policy.

## Information processed

- Account information and connection credentials needed to authenticate the extension.
- Your saved profile, résumé, preferences and answer bank, including contact information,
  location, employment, education, work authorisation and compensation answers where provided.
- Application form questions, labels, choices and current field values on pages where you use
  autofill, plus page URLs used to find and track an application.
- Assistant messages and recent conversation sent with each assistant request.
- For tracked applications: open, fill, error and submission-related events; filled field
  labels/values and unresolved field labels stored with the application run.
- AI usage and cost information needed to enforce credits, limits and billing choices.
- For pages whose form may be a job application, when "Apply button on forms" is on: the page's
  address without its query string, title, main heading, submit button text and the form's field
  kinds and labels, never what is typed into them (see "The Apply button's check" below).
- For job postings you open, when "Match score on job pages" is on: the posting's address, title,
  company, location and description (see "Job pages" below).

The extension does not collect general browsing history for advertising. Content scripts are
available across sites because employers use many different application domains. A fill starts
on your request, an ApplyShortly application link, or continuation of a form already started.
On the ApplyShortly website itself, the extension reads only whether the site is signed in, so
its own sign-in follows the website's.

Before it reads anything from a page, the extension shows a short data notice on its settings
page (what it reads, where it goes, troubleshooting records and what it never collects) and waits
until you choose "I agree". Until then it can sign in and show your account and AI settings, but
it reads and sends nothing from web pages. The agreement is kept on this device with the notice's
version; when what the extension sends changes, the new notice is shown once more.

## Where information goes

The extension requests profile data and sends the information above to its configured
ApplyShortly server to provide autofill, account connection, application tracking and requested
assistant features. Optional AI drafting and assistant requests send relevant messages, profile
or job information, questions, options and answers through that server to the selected provider.
The selected provider’s processing and retention terms apply. Custom/local provider keys are configured and stored on the device, not uploaded to ApplyShortly.

A source build with custom endpoint support can instead send answer-drafting and assistant chat requests directly from
the extension to a user-configured OpenAI-compatible provider. The request contains the question,
relevant professional profile fields and job context. The provider processes this information under
its own terms. The ApplyShortly server is still used for the account, profile and answer-bank lookup;
assistant chat also sends the conversation and form fields and values to the custom provider. When Agent based form assistant form filling is selected, the extension sends observed page content, form values, candidate profile, job context, action results and conversation directly to that provider for planning. It can include screenshots when screenshot sharing is enabled and the custom endpoint supports images. Page actions are subject to the extension's guarded command layer.

When the extension fills a field or attaches your résumé, that information becomes available to
the employer website. The website may read or transmit it before submission. Review that site's
privacy policy. The extension cannot control employer page scripts.

## The form agent

When you start the form agent, the extension uses Chrome's debugger permission on that tab only,
until it finishes or you stop it (Chrome shows a bar while it is attached). For Agent based form assistant filling, one planner runs in the extension for both provider modes. It processes the
page URL and title, questions, options, buttons, current field values, error messages, relevant
candidate profile, job context, user replies and action results. Platform AI sends planner
messages through ApplyShortly to its provider, subject to account usage and credit controls.
Custom AI provider sends these directly to the selected provider; its API key stays on this device.
The server remains involved in account/profile access and saved-answer lookup.

When “Send page screenshots to the AI” is enabled, agent-based planning may include a
screenshot of the application tab. Platform AI routes it through ApplyShortly. Compatible
custom endpoints receive it directly and apply their own retention terms.

With Platform AI, ApplyShortly may keep a troubleshooting record of an attempt when its operators
turn troubleshooting records on: each planning turn's messages and actions (text typed into
password fields removed), the field states without labels or values, up to eight recent
screenshots (never of a sign-in page or a page with a password field), the page's own console
and network error messages (addresses without query strings), and why a run stopped early, such
as a closed tab or a reload. The extension sends these page facts with each planning request; they
are not sent to the AI model. Records are encrypted, visible only to ApplyShortly administrators,
and their contents are deleted after 7 days, as described in ApplyShortly's privacy policy under
"Troubleshooting records". Nothing is recorded for a custom AI provider's planning turns. Rule based form assistant
continues to use the server step endpoint. Planner session state uses Chrome session storage; platform gateway sessions keep short-lived billing, usage and retry state. User-approved
answers may be saved to the answer bank. Employer pages can read filled values before submission.

## Job pages (match score and tailoring)

When "Match score on job pages" is on (the default) and you are signed in, the extension reads a
page only to decide whether it is a single job posting. When it is, the extension sends that
posting's address, title, company, location and description (at most 12,000 characters) to
ApplyShortly. ApplyShortly saves the job to your account and scores it against your profile; the
AI review of the match is free and within your plan's daily limit. Nothing is sent from pages that
are not postings, from the ApplyShortly website, webmail or chat sites, from sites you hid the
Apply button on, or from an unattended Autopilot window. The job stays out of Applications until
you tailor a résumé, cover letter or summary for it, which uses AI credits.
Turn this off in the sidebar's Settings tab or the settings page; "Check my match for this page" in the sidebar still works on request.

## The Apply button's check

When "Apply button on forms" is on (the default) and you are signed in and agreed to the data
notice, the extension's own rules look for a form that may be a job application, and show the
Apply button. Unless the form has a résumé/CV upload or an embedded applicant-tracking form, it
then sends the page's address without its query string, its title, main heading, submit button
text and the form's field kinds and labels to ApplyShortly AI (free) or, with My AI provider on,
directly to your provider, which answers whether the form is a job application. When the answer
is no, the button is hidden on that page. The answer is kept in the browser for the session, so a
page is checked once. Values typed into the form are never sent. Nothing is sent from the
ApplyShortly website, webmail or chat sites, or sites you hid the Apply button on.

## Autopilot windows

If you turn on nightly submission in ApplyShortly, the extension asks ApplyShortly about once a
minute whether a job needs your signed-in browser. A reply contains only that job's link, its
application number and a one-time code. The extension opens the link in a separate window and runs
Auto submit as described below, then closes that window. Nothing about your browsing is sent in the
request. You can turn this off in the extension's Settings.

## Auto submit and submission records

Ordinary filling does not submit. In versions that offer Auto submit, choosing it (in the
extension, or with Apply in ApplyShortly, which opens the job with a one-time code the extension
checks with ApplyShortly once) authorises
clicking the employer's Submit button after a three-second countdown with Cancel; closing or
minimising the panel cancels it. Auto submit checks detected required fields, browser validity,
an identifiable single Submit button and tracked application status. These checks depend on
page detection and do not guarantee correctness or employer acceptance. Required consent and
upload steps may still need you. Review answers, attachments and AI drafts first: an AI draft
can be submitted as filled without separate approval of that draft.

Submission sends form values and attachments to the employer or its application service.
For tracked applications, ApplyShortly stores attempt and confirmation events; an unconfirmed
attempt is Needs verification, excluded from submitted metrics, and blocks retries/autofill
until resolved. Confirmation may be detected on the page or supplied by the user. Starting the extension on a posting creates or reuses an application record in your connected
account using its URL, page title and company. Localhost and loopback forms are not registered and
remain untracked. Attempt and confirmation metadata (without form
answers) is kept in restricted local extension storage while delivery is pending; temporary
connection failures retry once a minute. Signing out clears pending metadata.

## Storage and security

Chrome extension-local storage holds the connection credential and preferences. Access is
restricted to trusted extension contexts; credentials are not placed in Chrome sync storage,
the installation package, or employer page scripts. Short-lived sign-in and tab state use
session storage. Profile data is fetched when needed to fill the page.

Keys for ApplyShortly-managed AI providers are sent to the ApplyShortly server and stored encrypted
there. Custom endpoint keys are stored in trusted extension-local storage on the device, not sent to
ApplyShortly, and removed when the custom provider is removed or the extension signs out. Local
storage is not described as an encrypted credential vault. Provider settings return configured-provider
metadata rather than the key. The server stores
hashes of extension authentication credentials and uses HTTPS for the hosted connection.

The assistant's conversation remains in the current page until you leave. The server processes
it per request without saving it as an account conversation. This does not mean all related
data is transient: tracked fill events and AI usage/cost records are stored separately, and
the selected provider's retention terms still apply.

## Choices and deletion

You may keep automatic AI drafting off, request individual drafts, or select a supported
personal AI key instead of ApplyShortly credits. In a build that includes custom endpoint support,
you can also save or remove a device-local provider in extension settings. You can replace or delete
provider keys in the applicable settings.
Logging out of the extension revokes its current credential and, for automatic sign-in, also
signs that browser out of the website. Uninstalling clears its browser
storage but does not delete the server account, profile or applications.

Saved profile, answers and application records remain until deleted. Account deletion removes
account-owned records and files from the active service. Routine hosted database backups can
contain deleted records until they expire after 14 days. Payment and AI providers apply their
own retention policies; downloaded exports remain copies you control. The operator is Guna (ApplyShortly).

## Chrome limited-use commitments

The operator approved the three Chrome certifications for v0.3.0 on 18 October 2026.
Re-check them against the next package and revised policy before release:
user data is not sold or transferred outside approved use cases; data is not used or transferred
for purposes unrelated to the extension's single purpose; and data is not used or transferred
to determine creditworthiness or for lending. The final disclosure must describe the selected
processors consistently with these commitments and the service's actual operation.
