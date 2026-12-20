function isCompletedReply(event) {
  if (event.type !== 'agent_end') return false;
  const message = event.messages?.at(-1);
  return message?.role === 'assistant' && message.stopReason === 'stop' &&
    message.content.some(block => block.type === 'text' && block.text.trim().length > 0);
}

module.exports = { isCompletedReply };
