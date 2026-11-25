# Telegram Permission Debug

Historical incident note; exact observation date was not recorded. The account,
group and permissions below describe that investigation, not current status.
Re-check the bot's own can_manage_topics permission before applying the remedy.
Debug commands run from app/feedcrawler-runner, not the cloud directory.
Current operating procedures: [operations](../../../project-os/operations.md).

## Ket luan

Group `Control Feed` cho phep member tao/quan ly topic, nhung bot `@Controllfeed_bot` chua co quyen rieng `can_manage_topics`.

Day la ly do `/add_topic <topic_name>` bi loi:

```text
Bad Request: not enough rights to create a topic
```

## Bang chung da test

### Chrome profile

Da mo Telegram Web bang `tools/debug_by_chrome.py` voi profile trong `.env`.

- `telegram_web_debug_group_wait.png`: group `Control Feed`, co topic `# General`.
- `telegram_web_debug_list_links.json`: gui `/list_links` tu tai khoan Telegram Web thanh cong, bot tra loi `Chua co link nao.`

Nhung file capture debug `telegram_web_debug*.json` va `telegram_web_debug*.png` la runtime artifacts, khong luu trong repo.

### Telegram Bot API

`getChat` cho group tra ve:

```text
permissions.can_manage_topics=true
```

Day la quyen mac dinh cua member trong group.

`getChatMember` cho chinh bot tra ve:

```text
status=administrator
can_manage_chat=true
can_manage_topics=false
```

Day moi la quyen ma Telegram Bot API dung khi goi `createForumTopic`.

## Cach sua dung

Vao Telegram group `Control Feed` bang owner/admin account:

1. Mo group info.
2. Vao Administrators.
3. Chon `@Controllfeed_bot`.
4. Bat quyen `Manage Topics` / `Manage Forum Topics`.
5. Luu lai.

Sau do test lai:

```bash
python3 tools/debug_by_chrome.py --command "/add_topic test-topic" --wait-after-send 12 --debug-output telegram_web_debug_add_topic.json
```

Neu `can_manage_topics=true`, Worker se tao topic qua Telegram API va luu topic vao D1.
