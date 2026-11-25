# Account intake workflow v1

This is a design-only workflow for adding social accounts to topic pools. It
does not change the active runner or cloud Worker and does not persist real
account data during the experiment.

## Entry point: shared video link

1. An operator shares a TikTok video URL in the Telegram admin chat.
2. The system normalizes the URL and resolves short links.
3. The system extracts the stable post ID and creator account ID/handle.
4. The system samples the creator profile and recent posts in read-only mode.
5. The evaluator proposes up to two languages and three topic IDs.
6. The evaluator calculates a manual or constrained consistency score.
7. The system sends a review card with `Approve` and `Reject` buttons.
8. No account is added to a pool before approval.

## Review card payload

The Telegram message should contain only the compact decision fields. Full
evidence can remain in a temporary review record or be opened through links.

```text
Account review

Source video: {source_video_url}
Creator: {display_name} (@{handle})
Profile: {profile_url}

Language: {language_codes}
Topics: {topic_ids}
Consistency: {score}/100 ({derived_level})
Activity: {activity_status}

Followers: {followers_or_unknown}
Total likes: {total_likes_or_unknown}
Latest observed post: {latest_post_at_or_unknown}

Evidence: {short_reason}
Review: pending
```

Inline keyboard:

```text
[Approve] [Reject]
[Open profile] [Open source video]
```

The two decision buttons are required. The link buttons are optional and do
not mutate data.

## Callback behavior

Use opaque review IDs in callback data rather than embedding URLs or labels:

```text
pool_review:approve:{review_id}
pool_review:reject:{review_id}
```

The handler must verify the Telegram admin, load the review, and make the
operation idempotent.

### Approve

- Re-check that the review is still `pending`.
- Validate the account identity and canonical profile URL.
- Validate at most two language codes and three topic IDs.
- Upsert the account identity and current snapshot.
- Replace the approved language/topic assignments for this review version.
- Add the approved account to one pool for each approved Small Topic. Language
  and platform stay on the account record and can filter pool views.
- Mark the review `approved` with reviewer and timestamp.
- Reply with the account and the derived pools.

### Reject

- Re-check that the review is still `pending`.
- Mark the review `rejected` with reviewer and timestamp.
- Do not create or modify account, topic, or pool membership.

Repeated clicks must return the existing decision and must not duplicate an
account or pool membership.

## Review record shape

The experiment can keep this record in memory or a temporary ignored file:

```json
{
  "review_id": "rvw_xxx",
  "source_video_url": "https://vt.tiktok.com/example",
  "source_post_id": "unknown_until_resolved",
  "platform": "tiktok",
  "account_id": "unknown_until_resolved",
  "handle": "unknown_until_resolved",
  "language": ["vi", "en"],
  "topics": ["education-english-learning"],
  "consistency_score": 70,
  "activity_status": "active",
  "review_status": "pending",
  "evidence_summary": "Recurring language-learning content with a secondary motivation theme.",
  "created_at": "2026-11-24T00:00:00Z"
}
```

`consistency_level` is derived for display only:

```text
null -> unknown
0-49 -> low
50-79 -> medium
80-100 -> high
```

## Sample evaluation from the supplied video

The supplied short link resolves to a TikTok post by `@oanh.english.chinese`.
The profile evidence shows English-learning, Chinese-speaking, learning-tip,
and motivation posts. A review card for this sample would therefore propose
two language codes and three candidate topics, but it should remain pending
until the operator confirms the labels.

```text
Account review

Source video: {resolved source video}
Creator: Kim Oanh (@oanh.english.chinese)
Profile: {TikTok profile URL}

Language: vi, en
Topics: education-english-learning, education-chinese-learning, lifestyle-motivation
Consistency: 65/100 (medium)
Activity: active

Followers: 4,074
Total likes: 21,600
Latest observed post: available from profile scan

Evidence: Recent profile posts repeatedly cover English, Chinese speaking, learning tips,
and motivation; no single subject dominates enough for a high-consistency score.
Review: pending

[Approve] [Reject]
[Open profile] [Open source video]
```

The sample values above are for message design only. The experimental workflow
must not write this real account into the normalized dataset before approval.

## Future entry point: keyword discovery

For a request such as “history videos in German”:

1. Convert the request into `language=de`, a controlled topic such as
   `culture-history`, and multilingual search keywords.
2. Search the platform for videos, not accounts only.
3. Group results by stable creator account ID and deduplicate creators.
4. Evaluate each creator using the same profile, recent-post, activity,
   language, topic, and consistency checks as a shared video link.
5. Apply hard gates before review: supported platform, sufficient evidence,
   language match, topic match, active status, and no duplicate account.
6. Send qualifying creators to the same Telegram review queue.
7. Add only approved creators to the derived pool.

Content quality is not automated in this phase. Discovery candidates and shared
links both go to comprehensive human review before pool admission. A reviewer
may inspect video, audio, subtitles, on-screen text or visual format when
captions are insufficient; a dancing or visual-only video cannot be judged from
caption text alone. Automatic admission remains disabled until a validated
quality rubric and reviewed reference set exist.
