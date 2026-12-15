import fs from "node:fs";
import path from "node:path";

export interface TopicMeta {
  id: string;
  label: string;
  bigTopicSlug: string;
  bigTopicLabel: string;
}

const BIG_TOPIC_LABELS_VI: Record<string, { slug: string; label: string }> = {
  "Education and languages": { slug: "education", label: "Giáo dục & Ngôn ngữ" },
  "Technology and AI": { slug: "technology", label: "Công nghệ & AI" },
  "Business and marketing": { slug: "business", label: "Kinh doanh" },
  "Finance and investment": { slug: "finance", label: "Tài chính" },
  "Career and productivity": { slug: "career", label: "Sự nghiệp & Hiệu suất" },
  "Relationships and psychology": { slug: "relationships", label: "Tình cảm & Tâm lý" },
  "Family and parenting": { slug: "family", label: "Gia đình" },
  "Health and fitness": { slug: "health", label: "Sức khỏe" },
  "Beauty and fashion": { slug: "beauty", label: "Làm đẹp & Thời trang" },
  "Food and cooking": { slug: "food", label: "Ẩm thực" },
  "Travel and culture": { slug: "travel", label: "Du lịch & Văn hóa" },
  "Home and lifestyle": { slug: "lifestyle", label: "Đời sống" },
  "Personal content": { slug: "personal", label: "Đời sống cá nhân" },
  "Automotive and mobility": { slug: "auto", label: "Xe & Di chuyển" },
  "Science and knowledge": { slug: "science", label: "Khoa học & Kiến thức" },
  "News and society": { slug: "news", label: "Tin tức & Xã hội" },
  "Entertainment and pop culture": { slug: "entertainment", label: "Giải trí" },
  "Gaming and esports": { slug: "gaming", label: "Game" },
  Sports: { slug: "sports", label: "Thể thao" },
  "Arts and creative work": { slug: "creative", label: "Sáng tạo" },
  "Pets and nature": { slug: "pets", label: "Thú cưng & Thiên nhiên" },
  "Hobbies and collections": { slug: "hobbies", label: "Sở thích" },
  "Shopping and product reviews": { slug: "shopping", label: "Review & Mua sắm" },
  "Professional and industry topics": { slug: "industry", label: "Ngành nghề" },
  "Faith, values and personal growth": { slug: "growth", label: "Phát triển bản thân" },
  "Mature and sensitive content": { slug: "mature", label: "Nội dung người lớn" },
};

const SMALL_TOPIC_LABELS_VI: Record<string, string> = {
  "education-english-learning": "Tiếng Anh",
  "education-chinese-learning": "Tiếng Trung",
  "education-japanese-learning": "Tiếng Nhật",
  "education-korean-learning": "Tiếng Hàn",
  "education-vietnamese-learning": "Tiếng Việt",
  "education-other-language-learning": "Ngôn ngữ khác",
  "education-pronunciation": "Phát âm",
  "education-vocabulary": "Từ vựng",
  "education-grammar": "Ngữ pháp",
  "education-translation": "Dịch thuật",
  "education-study-methods": "Phương pháp học",
  "education-exam-preparation": "Luyện thi",
  "education-school-subjects": "Môn học phổ thông",
  "education-university": "Đại học",
  "education-science-education": "Giáo dục khoa học",
  "technology-ai-tools": "Công cụ AI",
  "technology-ai-news": "Tin tức AI",
  "technology-ai-tutorials": "Hướng dẫn AI",
  "technology-generative-ai": "AI tạo sinh",
  "technology-machine-learning": "Machine Learning",
  "technology-programming": "Lập trình",
  "technology-web-development": "Phát triển web",
  "technology-mobile-development": "Phát triển ứng dụng",
  "technology-data": "Dữ liệu & Phân tích",
  "technology-cybersecurity": "An ninh mạng",
  "technology-cloud-devops": "Cloud & DevOps",
  "technology-automation": "Tự động hóa",
  "technology-gadgets": "Thiết bị công nghệ",
  "business-startups": "Khởi nghiệp",
  "business-marketing": "Marketing",
  "business-real-estate": "Bất động sản",
  "career-career-advice": "Định hướng nghề nghiệp",
  "career-productivity": "Năng suất cá nhân",
  "relationship-love": "Tình yêu",
  "relationship-dating": "Hẹn hò",
  "relationship-breakup": "Chia tay",
  "relationship-marriage": "Hôn nhân",
  "psychology-general": "Tâm lý",
  "psychology-emotional-wellbeing": "Cảm xúc & Tinh thần",
  "health-general": "Sức khỏe",
  "health-sleep": "Giấc ngủ",
  "lifestyle-daily-life": "Đời sống",
  "lifestyle-motivation": "Động lực sống",
  "personal-daily-life": "Đời sống cá nhân",
  "news-international-news": "Tin quốc tế",
  "news-politics": "Chính trị",
  "society-social-issues": "Vấn đề xã hội",
  "entertainment-comedy": "Hài hước",
  "entertainment-dance": "Nhảy",
  "entertainment-music-performance": "Âm nhạc",
  "creative-video-editing": "Dựng video",
  "industry-energy": "Năng lượng",
  "knowledge-explainers": "Giải thích kiến thức",
  "science-general": "Khoa học",
};

const TOPIC_ALIASES: Record<string, string> = {
  "education.chinese": "education-chinese-learning",
  "education.english": "education-english-learning",
};

interface CloudTaxonomyFile {
  topics?: Record<string, { big_topic?: string; label?: string }>;
}

export class TaxonomyLookup {
  private readonly rawTopics = new Map<string, { bigTopic: string; englishLabel: string }>();

  constructor(taxonomyJsonPath?: string) {
    if (taxonomyJsonPath && fs.existsSync(taxonomyJsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(taxonomyJsonPath, "utf8")) as CloudTaxonomyFile;
        if (parsed.topics) {
          for (const [id, entry] of Object.entries(parsed.topics)) {
            if (entry.big_topic) {
              this.rawTopics.set(id, {
                bigTopic: entry.big_topic,
                englishLabel: entry.label ?? id,
              });
            }
          }
        }
      } catch {
        // Ignore malformed optional taxonomy file; built-in mappings still work.
      }
    }
  }

  normalizeTopicId(rawTopic: string | null | undefined): string | null {
    if (!rawTopic) return null;
    const trimmed = rawTopic.trim();
    if (!trimmed) return null;
    return TOPIC_ALIASES[trimmed] ?? trimmed;
  }

  describe(rawTopic: string | null | undefined): TopicMeta | null {
    const id = this.normalizeTopicId(rawTopic);
    if (!id) return null;

    const cloud = this.rawTopics.get(id);
    let bigInfo = cloud ? BIG_TOPIC_LABELS_VI[cloud.bigTopic] : undefined;

    if (!bigInfo) {
      const prefix = id.split("-")[0] ?? "";
      bigInfo = inferBigTopicFromPrefix(prefix);
    }

    const fallbackLabel =
      id
        .split("-")
        .slice(1)
        .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
        .join(" ") || id;

    const label = SMALL_TOPIC_LABELS_VI[id] ?? cloud?.englishLabel ?? fallbackLabel;

    return {
      id,
      label,
      bigTopicSlug: bigInfo.slug,
      bigTopicLabel: bigInfo.label,
    };
  }

  describeBigTopic(slug: string | null | undefined): string | null {
    if (!slug) return null;
    const cleaned = slug.trim().toLowerCase();
    if (!cleaned) return null;
    for (const info of Object.values(BIG_TOPIC_LABELS_VI)) {
      if (info.slug === cleaned) return info.label;
    }
    const inferred = inferBigTopicFromPrefix(cleaned);
    return inferred.slug === cleaned ? inferred.label : cleaned;
  }
}

function inferBigTopicFromPrefix(prefix: string): { slug: string; label: string } {
  switch (prefix) {
    case "education":
      return { slug: "education", label: "Giáo dục & Ngôn ngữ" };
    case "technology":
      return { slug: "technology", label: "Công nghệ & AI" };
    case "relationship":
    case "psychology":
      return { slug: "relationships", label: "Tình cảm & Tâm lý" };
    case "entertainment":
      return { slug: "entertainment", label: "Giải trí" };
    case "sports":
      return { slug: "sports", label: "Thể thao" };
    case "gaming":
      return { slug: "gaming", label: "Game" };
    case "beauty":
    case "fashion":
      return { slug: "beauty", label: "Làm đẹp & Thời trang" };
    case "food":
      return { slug: "food", label: "Ẩm thực" };
    case "travel":
    case "culture":
      return { slug: "travel", label: "Du lịch & Văn hóa" };
    case "pets":
    case "nature":
      return { slug: "pets", label: "Thú cưng & Thiên nhiên" };
    case "auto":
    case "mobility":
      return { slug: "auto", label: "Xe & Di chuyển" };
    case "business":
      return { slug: "business", label: "Kinh doanh" };
    case "finance":
      return { slug: "finance", label: "Tài chính" };
    case "career":
      return { slug: "career", label: "Sự nghiệp & Hiệu suất" };
    case "health":
      return { slug: "health", label: "Sức khỏe" };
    case "lifestyle":
    case "home":
      return { slug: "lifestyle", label: "Đời sống" };
    case "personal":
      return { slug: "personal", label: "Đời sống cá nhân" };
    case "news":
    case "society":
      return { slug: "news", label: "Tin tức & Xã hội" };
    case "creative":
      return { slug: "creative", label: "Sáng tạo" };
    case "science":
    case "knowledge":
      return { slug: "science", label: "Khoa học & Kiến thức" };
    case "industry":
      return { slug: "industry", label: "Ngành nghề" };
    default:
      return { slug: "other", label: "Khác" };
  }
}

export function defaultTaxonomyPath(projectRoot: string): string {
  return path.resolve(projectRoot, "app/feedcontrol-cloud/src/taxonomy.json");
}
