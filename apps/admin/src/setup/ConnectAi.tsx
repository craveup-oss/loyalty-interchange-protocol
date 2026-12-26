const examplePrompt = "Show my loyalty program, then draft a change: buy 8 coffees, get one free.";

export function ConnectAi() {
  return (
    <div className="connect-ai">
      <h3>Change it with an AI assistant</h3>
      <p>
        In Claude Code, open this repository and approve the <code>lip</code> server.
        In Cursor, add <code>mcp.json</code> under Settings, MCP.
        The assistant can test ideas and save drafts. Only a person can publish them here.
      </p>
      <p>Then ask:</p>
      <blockquote>{examplePrompt}</blockquote>
    </div>
  );
}
