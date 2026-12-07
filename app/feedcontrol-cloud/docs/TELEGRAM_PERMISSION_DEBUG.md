# Telegram Permission Debug

Historical incident note; exact observation date was not recorded. The account,
group and permissions below describe that investigation, not current status.
Re-check the bot's own can_manage_topics permission before applying the remedy.
Debug commands run from app/feedcrawler-runner, not the cloud directory.
Current operating procedures: [operations](../../../project-os/operations.md).

## Conclusion

The `Control Feed` group allowed members to create/manage topics, but `@Controllfeed_bot` did not have its own `can_manage_topics` administrator permission.

This caused `/add_topic <topic_name>` to fail with:

```text
Bad Request: not enough rights to create a topic
```

## Observed Evidence

### Chrome profile

Opened Telegram Web using `tools/debug_by_chrome.py` with the profile configured in `.env`.

- `telegram_web_debug_group_wait.png`: `Control Feed` group showing `# General` topic.
- `telegram_web_debug_list_links.json`: sending `/list_links` from Telegram Web succeeded and returned the empty-list response.

Debug capture files (`telegram_web_debug*.json` and `telegram_web_debug*.png`) are runtime artifacts and are not stored in the repository.

### Telegram Bot API

`getChat` for the group returned:

```text
permissions.can_manage_topics=true
```

This is the default group member permission.

`getChatMember` for the bot itself returned:

```text
status=administrator
can_manage_chat=true
can_manage_topics=false
```

This administrator flag is what the Telegram Bot API checks when calling `createForumTopic`.

## Fix

Open the `Control Feed` Telegram group with an owner/admin account:

1. Open Group Info.
2. Go to Administrators.
3. Select `@Controllfeed_bot`.
4. Enable `Manage Topics` / `Manage Forum Topics`.
5. Save changes.

Then re-test:

```bash
python3 tools/debug_by_chrome.py --command "/add_topic test-topic" --wait-after-send 12 --debug-output telegram_web_debug_add_topic.json
```

Once `can_manage_topics=true`, the Worker creates the topic through the Telegram API and stores it in D1.
