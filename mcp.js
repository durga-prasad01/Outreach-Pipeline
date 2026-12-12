// mcp.js — the MCP server. This is the ONLY surface that talks to Claude.
// Claude connects to this app over MCP, calls these tools, and this app
// just stores/returns plain data. No model/AI API calls happen in here.

const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { z } = require("zod");
const { deliverMessage, emailMode } = require("./mailer");

const ok = (text, structuredContent) => ({ content: [{ type: "text", text }], structuredContent });
const fail = (err) => ({ content: [{ type: "text", text: `Error: ${err.message || err}` }], isError: true });

function describe(c) {
  const bits = [`#${c.id} ${c.name}`];
  const where = [c.role, c.company].filter(Boolean).join(" at ");
  if (where) bits.push(`(${where})`);
  if (c.email) bits.push(`<${c.email}>`);
  let status = `— ${c.stage}`;
  if (c.stage === "sent" && c.days_waiting != null) status += `, waiting ${c.days_waiting}d for a reply${c.stale ? " [needs follow-up]" : ""}`;
  bits.push(status);
  return bits.join(" ");
}

// `db` here is a user-scoped store from db.forUser(userId): every tool only
// sees and changes the contacts of the account that owns the MCP token.
// `user` is that account (used for the From name / Reply-To when sending).
function buildServer(db, user) {
  const server = new McpServer({ name: "outreach-pipeline", version: "1.1.0" });

  server.registerTool(
    "add_contact",
    {
      title: "Add contact",
      description:
        "Add a new contact to the outreach pipeline. Use this when the user wants to start tracking someone they plan to reach out to. Include their email if known so the message can be sent from the app.",
      inputSchema: {
        name: z.string().describe("Full name of the contact"),
        email: z.string().optional().describe("Their email address, if known"),
        company: z.string().optional().describe("Company or organization name"),
        role: z.string().optional().describe("Their job title or role"),
        notes: z.string().optional().describe("Any context about who they are or why you're reaching out"),
      },
    },
    async (args) => {
      try {
        const contact = db.addContact(args);
        return ok(
          `Added contact #${contact.id}: ${contact.name}${contact.company ? " at " + contact.company : ""}${contact.email ? " <" + contact.email + ">" : " (no email yet)"}. Stage: ${contact.stage}.`,
          { contact }
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "log_outreach",
    {
      title: "Save drafted message",
      description:
        "Save an outreach message you've written for a contact (a cold email, follow-up, or LinkedIn note) so the user can review and edit it on their board before it goes out. Nothing is sent by this tool. Call it right after drafting a message for a contact_id.",
      inputSchema: {
        contact_id: z.number().describe("The id of the contact this message is for"),
        text: z.string().describe("The full message body"),
        subject: z.string().optional().describe("Email subject line (for email messages)"),
        channel: z.string().optional().describe("How it will be sent: email (default), linkedin, sms, ..."),
      },
    },
    async ({ contact_id, text, subject, channel }) => {
      try {
        const { contact, message_id } = db.logOutreach({ contact_id, text, subject, channel });
        return ok(
          `Saved draft message #${message_id} for ${contact.name}. It's on their board to review and edit. Nothing has been sent.`,
          { contact, message_id }
        );
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "send_message",
    {
      title: "Send email",
      description:
        `Send a saved email draft to the contact for real. ${emailMode() === "resend" ? "This delivers an actual email." : "No email provider is configured, so the send is simulated and only logged."} ` +
        "Only call this when the user has explicitly asked you to send it. Pass message_id, or contact_id to send that contact's latest unsent draft. Moves the contact to 'sent'.",
      inputSchema: {
        message_id: z.number().optional().describe("The id of the message to send (returned by log_outreach)"),
        contact_id: z.number().optional().describe("Send this contact's latest unsent draft instead"),
      },
    },
    async ({ message_id, contact_id }) => {
      try {
        if (message_id == null && contact_id == null) throw new Error("Pass message_id or contact_id");
        const id = message_id ?? db.latestUnsentMessage(contact_id).id;
        const result = await deliverMessage(db, user, id);
        const how = result.status === "sent" ? "Sent" : "Simulated send (no email provider configured) for";
        return ok(`${how} "${result.subject}" to ${result.contact.name} <${result.to}>. Stage is now ${result.contact.stage}.`, result);
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "update_stage",
    {
      title: "Update pipeline stage",
      description: "Move a contact to a new pipeline stage: new, drafted, sent, replied, won, or lost. Use 'replied' when the user says someone wrote back.",
      inputSchema: {
        contact_id: z.number().describe("The id of the contact to update"),
        stage: z.enum(db.STAGES).describe("The new stage"),
      },
    },
    async ({ contact_id, stage }) => {
      try {
        const contact = db.updateStage({ contact_id, stage });
        return ok(`${contact.name} is now in stage: ${contact.stage}.`, { contact });
      } catch (err) {
        return fail(err);
      }
    }
  );

  server.registerTool(
    "list_contacts",
    {
      title: "List contacts",
      description: "List contacts in the pipeline, optionally filtered by stage. Check this before adding someone, to avoid duplicates.",
      inputSchema: {
        stage: z.enum(db.STAGES).optional().describe("Only return contacts in this stage"),
      },
    },
    async ({ stage }) => {
      const contacts = db.listContacts({ stage });
      return ok(contacts.map(describe).join("\n") || "No contacts yet.", { contacts });
    }
  );

  server.registerTool(
    "list_stale_contacts",
    {
      title: "Who needs a follow-up?",
      description:
        `List contacts who were sent a message but haven't replied in a while (default ${db.STALE_DAYS}+ days), longest-waiting first. Use this when the user asks who they haven't heard back from, then offer to draft follow-ups with log_outreach.`,
      inputSchema: {
        days: z.number().optional().describe(`Minimum days without a reply (default ${db.STALE_DAYS})`),
      },
    },
    async ({ days }) => {
      const contacts = db.listStaleContacts({ days });
      const text = contacts.length
        ? contacts
            .map((c) => {
              const last = [...c.messages].reverse().find((m) => m.sent_at);
              return `${describe(c)}${last ? `\n   last message: "${last.subject || last.text.slice(0, 60)}"` : ""}`;
            })
            .join("\n")
        : `Nobody has been waiting ${days ?? db.STALE_DAYS}+ days. You're all caught up.`;
      return ok(text, { contacts });
    }
  );

  return server;
}

// Which user is this MCP request for? Token comes from the URL (/mcp/<token>)
// or from an "Authorization: Bearer <token>" header.
function tokenFrom(req) {
  if (req.params && req.params.token) return req.params.token;
  const auth = req.headers.authorization || "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
}

function jsonRpcError(res, status, code, message) {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

// Stateless streamable-HTTP handler: a fresh MCP server+transport per request,
// bound to the data of the user who owns the token.
function createMcpHandler(db) {
  return async (req, res) => {
    if (req.method === "OPTIONS") return res.status(204).end();
    if (req.method !== "POST") {
      return jsonRpcError(res, 405, -32000, "Method not allowed. Use POST.");
    }
    const user = db.getUserByMcpToken(tokenFrom(req));
    if (!user) {
      return jsonRpcError(
        res,
        401,
        -32001,
        "Unknown or missing MCP token. Sign in to Outreach Pipeline and copy your personal URL from 'Connect Claude'."
      );
    }
    try {
      const server = buildServer(db.forUser(user.id), user);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        transport.close();
        server.close();
      });
    } catch (err) {
      console.error("Error handling MCP request:", err);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
    }
  };
}

module.exports = { buildServer, createMcpHandler };
