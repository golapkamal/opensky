// Shared validation for non-streaming OpenAI-compatible completion probes.
// Match the chat reader's requirement for a real assistant message, but do not
// require finish_reason: some compatible gateways omit it on valid responses.
function hasUsableCompletion(body) {
  if (!body || typeof body !== "object" || body.error) return false;
  if (!Array.isArray(body.choices) || body.choices.length === 0) return false;
  if (body.choices.some((choice) => !choice || typeof choice !== "object" || choice.error))
    return false;
  return body.choices.some(
    (choice) =>
      typeof choice.message?.content === "string" &&
      choice.message.content.trim().length > 0,
  );
}

module.exports = { hasUsableCompletion };
