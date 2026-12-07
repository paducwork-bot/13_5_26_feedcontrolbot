-- Additive deep channel profile, post evidence, creator & target-audience metadata (Level 2).
ALTER TABLE Account_Snapshots ADD COLUMN bio TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN bio_link TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN verified INTEGER;
ALTER TABLE Account_Snapshots ADD COLUMN verify_reason TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN content_count INTEGER;
ALTER TABLE Account_Snapshots ADD COLUMN following_count INTEGER;
ALTER TABLE Account_Snapshots ADD COLUMN region TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN is_commercial INTEGER;
ALTER TABLE Account_Snapshots ADD COLUMN public_gender TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN public_age INTEGER;
ALTER TABLE Account_Snapshots ADD COLUMN avatar_url TEXT;
ALTER TABLE Account_Snapshots ADD COLUMN profile_stats_json TEXT;

ALTER TABLE Post_Observations ADD COLUMN kind TEXT;
ALTER TABLE Post_Observations ADD COLUMN duration_ms INTEGER;
ALTER TABLE Post_Observations ADD COLUMN collects INTEGER;
ALTER TABLE Post_Observations ADD COLUMN tags_json TEXT;
ALTER TABLE Post_Observations ADD COLUMN music_title TEXT;
ALTER TABLE Post_Observations ADD COLUMN is_original_sound INTEGER;
ALTER TABLE Post_Observations ADD COLUMN location TEXT;
ALTER TABLE Post_Observations ADD COLUMN transcript_excerpt TEXT;
ALTER TABLE Post_Observations ADD COLUMN transcript_source TEXT;
ALTER TABLE Post_Observations ADD COLUMN ocr_excerpt TEXT;

ALTER TABLE Account_Assessments ADD COLUMN evidence_depth TEXT;
ALTER TABLE Account_Assessments ADD COLUMN inspected_video_count INTEGER;
ALTER TABLE Account_Assessments ADD COLUMN creator_type TEXT;
ALTER TABLE Account_Assessments ADD COLUMN creator_gender TEXT;
ALTER TABLE Account_Assessments ADD COLUMN creator_age_group TEXT;
ALTER TABLE Account_Assessments ADD COLUMN commercial_intent TEXT;
ALTER TABLE Account_Assessments ADD COLUMN audience_gender TEXT;
ALTER TABLE Account_Assessments ADD COLUMN audience_age_groups TEXT;
ALTER TABLE Account_Assessments ADD COLUMN audience_confidence TEXT;
ALTER TABLE Account_Assessments ADD COLUMN style_summary TEXT;
ALTER TABLE Account_Assessments ADD COLUMN audience_summary TEXT;
