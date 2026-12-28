export interface GmailSetupPart {
  title: string;
  /** Shown to the owner, one paragraph each. */
  body: string[];
  /** Google's page where this step is done. */
  link?: { label: string; url: string };
  /** Google's pages the text was checked against. For maintainers; not shown. */
  sources: string[];
  /** What could not be confirmed on those pages. For maintainers; not shown. */
  unverified?: string[];
}

export interface GmailSetupGuide {
  title: string;
  intro: string[];
  /** In order. Show them numbered. */
  steps: GmailSetupPart[];
  /** The longer way, for when the quick one above does not fit. Its steps take the place of the first two. */
  otherWay: { title: string; intro: string; steps: GmailSetupPart[] };
  /** Things worth knowing that are not steps. */
  notes: GmailSetupPart[];
}

const CONSENT = "https://developers.google.com/workspace/guides/configure-oauth-consent";
const CREDENTIALS = "https://developers.google.com/workspace/guides/create-credentials";
const CLIENTS = "https://support.google.com/cloud/answer/15549257";
const AUDIENCE = "https://support.google.com/cloud/answer/15549945";
const UNVERIFIED_APPS = "https://support.google.com/cloud/answer/7454865";
const NO_VERIFICATION = "https://support.google.com/cloud/answer/13464323";
const TOKEN_EXPIRY = "https://developers.google.com/identity/protocols/oauth2";
const SCOPES = "https://developers.google.com/workspace/gmail/api/auth/scopes";
const PERSONAL = "https://support.google.com/cloud/answer/15544987";
const PERSONAL_SETUP = "https://console.cloud.google.com/auth/overview/personal";
const ENABLE_APIS = "https://developers.google.com/workspace/guides/enable-apis";
const LINKED_APPS = "https://support.google.com/accounts/answer/13533235";
const VERIFICATION = "https://support.google.com/cloud/answer/13463073";

const READING_NOTE: GmailSetupPart = {
  title: "Reading mail is a bigger permission",
  body: [
    "Google treats reading mail as the most sensitive kind of permission. An app offered to the public has to pass " +
      "Google's review and a yearly security check before it may read mail.",
    "Your registration is used only by you. Google says its review is not needed for a registration made for personal use, when you " +
      "chose Internal, or while the Audience page says Testing. We have not been able to confirm that Google allows reading mail after the status " +
      "is changed to In production without its review.",
    "You can allow sending now and reading later. Each has its own line in Settings, with an Allow link when it is missing."
  ],
  sources: [SCOPES, VERIFICATION, NO_VERIFICATION],
  unverified: [
    "Whether the exemption for a registration with fewer than 100 users covers restricted permissions such as gmail.readonly.",
    "Whether Google asks for a security assessment from a self-hosted install that stores reply text for one restaurant."
  ]
};

const COPY_STEP: GmailSetupPart = {
  title: "Copy the Client ID and Client secret into OpenRegulars",
  body: [
    "Google now shows a Client ID and a Client secret. Copy both and save them in the boxes on this page.",
    "Google shows the whole Client secret only this once. If you lose it, open the client in Google Cloud, click Add Secret, and use the new one.",
    "OpenRegulars stores the Client secret encrypted and never shows it again."
  ],
  sources: [PERSONAL, CLIENTS],
  unverified: [
    "Google's credentials guide says client secrets are not used for Web applications, while its sign-in guide lists the secret as optional. OpenRegulars sends it."
  ]
};

const GMAIL_API_STEP: GmailSetupPart = {
  title: "Turn on the Gmail API",
  body: [
    "In the Google Cloud menu, go to APIs & Services, then Library, then Google Workspace. Check that the same project is chosen at the top.",
    "Click Gmail API, then click Enable. Without this, connecting works but no email can be sent."
  ],
  sources: [ENABLE_APIS],
  unverified: ["Where the project is chosen on Google's page."]
};

const CONNECT_STEP: GmailSetupPart = {
  title: "Connect your mail account",
  body: [
    "Press Connect on this page. It appears once both boxes are saved. On Google's screen, choose the address you want to send from.",
    "Google shows what OpenRegulars is asking for. If there is a box next to sending email, make sure it is ticked, then allow it.",
    "A new client can take from 5 minutes to a few hours to start working. If Connect fails straight away, wait a while and try again."
  ],
  sources: [CLIENTS, "https://developers.google.com/identity/protocols/oauth2/web-server"],
  unverified: ["That the permission appears as a box the owner can untick on every account type."]
};

/**
 * The steps an owner or their helper follows in Google Cloud, in plain
 * words. Menu names are Google's own, as its documentation gave them when
 * this was written; Google renames them from time to time.
 */
export function gmailSetupGuide(input: {
  redirectUri: string;
  /** Adds what the owner needs to know to let OpenRegulars read mail for guests' replies. */
  readReplies?: boolean;
}): GmailSetupGuide {
  const reading = input.readReplies === true;
  return {
    title: "Send email from your own Gmail address",
    intro: [
      (reading
        ? "OpenRegulars can send email to your guests from your restaurant's own Gmail or Google Workspace address, and " +
          "show guests' replies next to each guest. OpenRegulars always asks you before it sends anything. "
        : "OpenRegulars can send email to your guests from your own Gmail or Google Workspace address. ") +
        "Google asks you to register OpenRegulars with it first. You do this once.",
      reading
        ? "You choose what to allow. With sending alone, OpenRegulars cannot read your mail. If you also allow reading, it " +
          "reads mail to find guests' replies. It can never delete mail."
        : "After you connect, OpenRegulars can send email as you. It cannot read, search or delete your mail.",
      "You need a Google account. This server needs an address that starts with https://, or you do this on the computer it runs on."
    ],
    steps: [
      {
        title: "Open Google's quick setup for personal use",
        body: [
          "Sign in with the Google account you want to send from. Only the account that does this setup can be connected later, and Google does not let you change that afterwards.",
          "\"Personal use\" is Google's name for a registration that only one account uses. It is the simplest one: no review, no warning screen, and no reconnecting every week."
        ],
        link: { label: "Open Google's quick setup", url: PERSONAL_SETUP },
        sources: [PERSONAL, AUDIENCE],
        unverified: ["The words on the quick setup page itself: it can only be seen signed in, and Google's help page describes it."]
      },
      {
        title: "Create the client",
        body: [
          "Let Google create a new project. For Application type, choose Web application.",
          `Under Authorized redirect URIs, add this address exactly: ${input.redirectUri}`,
          "Agree to the terms, then click Continue."
        ],
        sources: [PERSONAL, CLIENTS]
      },
      COPY_STEP,
      GMAIL_API_STEP,
      CONNECT_STEP
    ],
    otherWay: {
      title: "If the quick setup does not fit",
      intro: "Use this longer way when a different Google account has to look after the setup, when Google does not offer the quick " +
        "setup to your account, or when this account's project was already set up another way. These steps replace steps 1 and 2.",
      steps: [
        {
          title: "Create a project in Google Cloud",
          body: [
            "Open console.cloud.google.com and sign in with the Google account that should look after this setup.",
            "Create a new project and name it after your restaurant, for example \"Corner Bistro rewards\"."
          ],
          sources: [ENABLE_APIS],
          unverified: ["The exact buttons for creating a project: Google's page only links to a separate guide."]
        },
        {
          title: "Tell Google who is asking",
          body: [
            "In the menu, go to Google Auth platform, then Branding. If you see \"Google Auth platform not configured yet\", click Get Started.",
            "App name: type your restaurant's name. You will see this name on Google's screen when you connect.",
            "User support email: choose your own address. Click Next.",
            "Audience: choose Internal if your restaurant uses Google Workspace and the address you send from belongs to it. " +
              "Otherwise choose External. Click Next.",
            "Contact information: type your email address. Click Next.",
            "Tick \"I agree to the Google API Services: User Data Policy\", click Continue, then click Create."
          ],
          sources: [CONSENT, AUDIENCE]
        },
        {
          title: "If you chose External, add yourself under Test users",
          body: [
            "Click Audience. Under Test users, click Add users.",
            "Type the Gmail address you want to send from, then click Save.",
            "Only the addresses on this list can connect while the Audience page says Testing. The list holds up to 100 addresses.",
            "If you chose Internal, skip this step."
          ],
          sources: [CONSENT, AUDIENCE]
        },
        {
          title: "Choose what OpenRegulars may do",
          body: [
            "Click Data Access, then Add or Remove Scopes.",
            "Find the line that ends in gmail.send (\"Send email on your behalf\") and tick it. If it is not listed, do step 4 above first.",
            ...(reading
              ? ["To see guests' replies next to each guest, also tick the line that ends in gmail.readonly. Leave it unticked if you only want to send."]
              : []),
            "Click Save. Do not tick anything else."
          ],
          sources: [CONSENT, SCOPES],
          unverified: ["How these lines are labelled inside Google's scope picker, and that a line is missing until the Gmail API is on."]
        },
        {
          title: "Create the client",
          body: [
            "In the menu, go to Google Auth platform, then Clients. Click Create Client.",
            "Application type: choose Web application. Name: type OpenRegulars. Only you see this name.",
            `Under Authorized redirect URIs, click Add URI and paste this address exactly: ${input.redirectUri}`,
            "Click Create, then go on with step 3 above."
          ],
          sources: [CREDENTIALS, CLIENTS]
        }
      ]
    },
    notes: [
      ...(reading ? [READING_NOTE] : []),
      {
        title: "A warning that Google has not verified this app",
        body: [
          "If you used the longer way and chose External, Google shows a warning before the permission screen that it has not verified this app. This is expected, and nothing is wrong.",
          "The \"app\" is your own private registration from the steps above. Google reviews apps that are offered to the public, " +
            "and yours is used only by you. You can continue past the warning.",
          "With the quick setup, or when you chose Internal, Google does not show this warning."
        ],
        sources: [UNVERIFIED_APPS, NO_VERIFICATION, AUDIENCE, PERSONAL],
        unverified: ["The words on the warning screen and on the link that continues past it (commonly \"Advanced\")."]
      },
      {
        title: "If you chose External: connecting again every 7 days",
        body: [
          "While the Audience page says Testing, Google ends the connection 7 days after you connect. " +
            "OpenRegulars then stops sending and asks you to press Connect again.",
          "This does not apply to the quick setup or to Internal. Those are the sure ways to avoid it.",
          "With External, Google's pages point to one thing to try: on the Audience page in Google Cloud, click Publish app, " +
            "which changes the status to In production. Google says a registration used by fewer than 100 people does not have to go through its " +
            "review, and that you will keep seeing the warning screen. We have not been able to confirm that this ends " +
            "the weekly reconnect, so look at this page again a week after you try it."
        ],
        sources: [TOKEN_EXPIRY, AUDIENCE, NO_VERIFICATION, "https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance"],
        unverified: [
          "That changing the status to In production without Google's review ends the 7-day expiry. Google states the 7-day " +
            "rule only for Testing, and another of its pages says sensitive permissions cannot be used in production without review."
        ]
      },
      {
        title: "Other reasons Google may end the connection",
        body: [
          "Google also ends the connection if you change your Google password, if you remove OpenRegulars' access on the " +
            "Linked apps page of your Google Account, or if nothing is sent for six months.",
          "OpenRegulars notices the next time it uses the connection, then stops sending and shows Connect again here."
        ],
        sources: [TOKEN_EXPIRY, LINKED_APPS]
      },
      {
        title: "How much you can send",
        body: [
          "Google limits how much one account can send in a day: 500 emails for a personal Gmail account, and 2,000 for a paid " +
            "Google Workspace account (500 during a Workspace trial). Your everyday email counts towards the same limit.",
          "OpenRegulars starts at 100 emails a day. You can change that in Settings."
        ],
        sources: [
          "https://support.google.com/mail/answer/22839",
          "https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace"
        ]
      }
    ]
  };
}
