# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. Disabling or removing a generator falls back to the environment's default text generation model.

## Conversation translation

Add a `translation` entry to the environment's server `settings.json`. Set the full Anthropic Messages endpoint and the model it accepts. Set `apiKeyEnv` to the name of an environment variable on that server if the endpoint requires a key.

```json
{
  "translation": {
    "endpoint": "https://translate.example.com/v1/messages",
    "model": "your-translation-model",
    "apiKeyEnv": "T3_TRANSLATION_API_KEY",
    "maxTokens": 8192
  }
}
```

In a Claude Code session, each prompt you type waits for the server to translate it into English. This applies to desktop, web, and mobile sends. If the translation endpoint is missing, configuring it lets waiting prompts proceed. Use **Cancel send** to discard a pending prompt.

Claude’s completed replies and thinking updates can be read in Simplified Chinese. **Auto-translate conversation** in the thread menu (thread settings on mobile) controls this reading preference. Failed translations retry one second after each failure. The server keeps pending messages, translations, and terminology in `translations.sqlite3` in its state directory and resumes pending work after a restart.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
