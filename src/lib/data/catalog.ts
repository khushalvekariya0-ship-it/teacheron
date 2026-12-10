import type { Grade, Level, Subject, SubjectCategory, TeachingMode, TutorCategory } from "@/lib/types";

/*
 * The subject catalog: main subjects ("categories", e.g. Mathematics) and their sub-categories
 * ("subjects", e.g. Algebra). Admins manage it in Admin → Subjects; the edited copy lives in the
 * store, which keeps the live registry below in sync, so every page reads the same list:
 * React components use `useCatalog()` (re-renders on change); plain modules use `getCatalog()`,
 * `getSubject()` and `subjectName()`. Server-only code (static params, metadata) uses the defaults.
 *
 * The site ships with the STARTER_* list (26 subjects, 365 sub-categories); admins edit, hide or delete
 * any of it and add their own. "Use the starter list" in admin restores anything missing from it.
 */

export const STARTER_SUBJECT_CATEGORIES: SubjectCategory[] = [
  { slug: "math", name: "Mathematics", description: "From early numeracy to calculus and statistics." },
  { slug: "science", name: "Science", description: "Biology, chemistry, physics and earth science." },
  { slug: "english", name: "English & Writing", description: "Reading, writing, literature and composition." },
  { slug: "test-prep", name: "Test Prep", description: "SAT, ACT, AP, IELTS, TOEFL and other exams." },
  { slug: "languages", name: "World Languages", description: "Spanish, French, Mandarin and more." },
  { slug: "computer-science", name: "Computer Science", description: "Programming, data and computational thinking." },
  { slug: "social-studies", name: "History & Social Studies", description: "US and world history, government, economics." },
  { slug: "arts", name: "Music & Arts", description: "Instruments, voice, drawing and design." },
  { slug: "learning-support", name: "Learning Support", description: "Study skills, executive function and specialized support." },
  { slug: "business", name: "Business & Finance", description: "Accounting, economics, management and finance." },
  { slug: "engineering", name: "Engineering & Technology", description: "Engineering, electronics and the maths behind them." },
  { slug: "health", name: "Medicine & Health", description: "Anatomy, nursing, pharmacology and health sciences." },
  { slug: "early-years", name: "Early Years", description: "Preschool and kindergarten learning through play." },
  { slug: "music", name: "Music", description: "Instruments, singing, Indian classical and music theory." },
  { slug: "dance", name: "Dance", description: "Classical, Bollywood, hip hop, ballet and more." },
  { slug: "fitness", name: "Yoga & Fitness", description: "Yoga, meditation, fitness, sports and martial arts." },
  { slug: "hobbies", name: "Hobbies & Life Skills", description: "Chess, cooking, photography, public speaking and everyday skills." },
  { slug: "school", name: "School Classes & Boards", description: "Every class and board: CBSE, ICSE, GSEB, state boards, IB, IGCSE and more." },
  { slug: "law", name: "Law & Legal Studies", description: "Criminal, contract, constitutional, corporate and international law." },
  { slug: "psychology", name: "Psychology & Social Sciences", description: "Psychology, sociology, philosophy, political science and linguistics." },
  { slug: "software", name: "Software & Tools", description: "Excel, Photoshop, AutoCAD, Tally, video editing and other software." },
  { slug: "certifications", name: "Professional Certifications", description: "CA, CFA, PMP, AWS, Cisco and other professional qualifications." },
  { slug: "sports", name: "Sports & Martial Arts", description: "Cricket, football, swimming, tennis, karate, kung fu and more." },
  { slug: "cooking", name: "Cooking & Baking", description: "Cuisines, baking, desserts and cooking techniques." },
  { slug: "crafts", name: "Crafts & DIY", description: "Knitting, pottery, woodwork, paper craft and handmade skills." },
  { slug: "spirituality", name: "Religion & Spirituality", description: "Meditation, Vedas, Sanskrit texts, theology and spiritual practice." },
];

export const STARTER_SUBJECTS: Subject[] = [
  // Math
  { slug: "elementary-math", name: "Elementary Math", category: "math", summary: "Number sense, operations, fractions and early problem solving.", popular: false },
  { slug: "pre-algebra", name: "Pre-Algebra", category: "math", summary: "Ratios, integers, expressions and the bridge to algebra." },
  { slug: "algebra", name: "Algebra", category: "math", summary: "Linear equations, functions, systems and polynomials.", popular: true },
  { slug: "geometry", name: "Geometry", category: "math", summary: "Proofs, congruence, similarity, trigonometry and area." },
  { slug: "precalculus", name: "Precalculus", category: "math", summary: "Functions, trigonometry and limits in preparation for calculus." },
  { slug: "calculus", name: "Calculus", category: "math", summary: "Limits, derivatives, integrals, AP Calculus AB and BC.", popular: true },
  { slug: "statistics", name: "Statistics", category: "math", summary: "Probability, distributions, inference and AP Statistics." },
  // Science
  { slug: "biology", name: "Biology", category: "science", summary: "Cells, genetics, ecology and AP Biology.", popular: true },
  { slug: "chemistry", name: "Chemistry", category: "science", summary: "Stoichiometry, bonding, reactions and AP Chemistry.", popular: true },
  { slug: "physics", name: "Physics", category: "science", summary: "Mechanics, electricity, waves and AP Physics.", popular: true },
  { slug: "earth-science", name: "Earth Science", category: "science", summary: "Geology, weather, climate and astronomy." },
  // English
  { slug: "reading", name: "Reading", category: "english", summary: "Phonics, fluency and reading comprehension." },
  { slug: "writing", name: "Writing", category: "english", summary: "Grammar, structure, argument and revision.", popular: true },
  { slug: "english-literature", name: "English Literature", category: "english", summary: "Close reading, analysis and AP Literature." },
  { slug: "college-essays", name: "College Essays", category: "english", summary: "Personal statements and supplemental essays." },
  // Test prep
  { slug: "sat", name: "SAT Prep", category: "test-prep", summary: "Digital SAT math, reading and writing strategy.", popular: true },
  { slug: "act", name: "ACT Prep", category: "test-prep", summary: "English, math, reading and science sections.", popular: true },
  { slug: "ap-exams", name: "AP Exams", category: "test-prep", summary: "Subject-specific preparation for AP exams." },
  { slug: "gre", name: "GRE", category: "test-prep", summary: "Quantitative, verbal and analytical writing." },
  { slug: "lsat", name: "LSAT", category: "test-prep", summary: "Logical reasoning and reading comprehension." },
  // Languages
  { slug: "spanish", name: "Spanish", category: "languages", summary: "Conversation, grammar and AP Spanish.", popular: true },
  { slug: "french", name: "French", category: "languages", summary: "Conversation, grammar and AP French." },
  { slug: "mandarin", name: "Mandarin Chinese", category: "languages", summary: "Pinyin, characters, speaking and listening." },
  { slug: "esl", name: "English as a Second Language", category: "languages", summary: "Conversational and academic English for learners." },
  // CS
  { slug: "python", name: "Python", category: "computer-science", summary: "Programming fundamentals, data and automation.", popular: true },
  { slug: "java", name: "Java", category: "computer-science", summary: "Object-oriented programming and AP Computer Science A." },
  { slug: "web-development", name: "Web Development", category: "computer-science", summary: "HTML, CSS, JavaScript and modern frameworks." },
  { slug: "ap-computer-science", name: "AP Computer Science", category: "computer-science", summary: "AP CSA and AP CS Principles." },
  // Social studies
  { slug: "us-history", name: "US History", category: "social-studies", summary: "APUSH, primary sources and document-based questions." },
  { slug: "world-history", name: "World History", category: "social-studies", summary: "Global history and AP World History." },
  { slug: "economics", name: "Economics", category: "social-studies", summary: "Micro and macroeconomics, AP Economics." },
  { slug: "government", name: "Government & Civics", category: "social-studies", summary: "US government, politics and AP Gov." },
  // Arts
  { slug: "piano", name: "Piano", category: "arts", summary: "Technique, theory and repertoire for all levels." },
  { slug: "guitar", name: "Guitar", category: "arts", summary: "Acoustic and electric, chords, theory and style." },
  { slug: "drawing", name: "Drawing", category: "arts", summary: "Fundamentals, observation and portfolio work." },
  // Learning support
  { slug: "study-skills", name: "Study Skills", category: "learning-support", summary: "Organization, note-taking and test preparation habits." },
  { slug: "executive-function", name: "Executive Function Coaching", category: "learning-support", summary: "Planning, prioritization and follow-through." },
  { slug: "dyslexia-support", name: "Dyslexia Support", category: "learning-support", summary: "Structured literacy approaches such as Orton-Gillingham." },
  // math (added 2026-11-25)
  { slug: "discrete-math", name: "Discrete Math", category: "math", summary: "Logic, sets, counting, graphs and proofs." },
  { slug: "applied-mathematics", name: "Applied Mathematics", category: "math", summary: "Maths for real problems in science, engineering and finance." },
  { slug: "pure-mathematics", name: "Pure Mathematics", category: "math", summary: "Proof-based university maths: analysis, algebra and number theory." },
  // science (added 2026-11-25)
  { slug: "general-science", name: "General Science", category: "science", summary: "Core ideas across biology, chemistry and physics." },
  { slug: "physical-science", name: "Physical Science", category: "science", summary: "Matter, energy, forces and motion." },
  { slug: "organic-chemistry", name: "Organic Chemistry", category: "science", summary: "Carbon compounds, reactions, mechanisms and synthesis." },
  { slug: "biochemistry", name: "Biochemistry", category: "science", summary: "The chemistry of living things: proteins, enzymes and metabolism." },
  { slug: "mechanics", name: "Mechanics", category: "science", summary: "Forces, motion, energy and momentum." },
  { slug: "microbiology", name: "Microbiology", category: "science", summary: "Bacteria, viruses and fungi, and how they affect health." },
  { slug: "genetics", name: "Genetics", category: "science", summary: "DNA, genes, inheritance and variation." },
  { slug: "ecology", name: "Ecology", category: "science", summary: "How living things interact with each other and their environment." },
  { slug: "geology", name: "Geology", category: "science", summary: "Rocks, minerals, landforms and the history of the Earth." },
  { slug: "neuroscience", name: "Neuroscience", category: "science", summary: "The brain and nervous system, and how they shape behaviour." },
  // english (added 2026-11-25)
  { slug: "conversational-english", name: "Conversational English", category: "english", summary: "Speaking practice for everyday confidence and fluency." },
  { slug: "english-grammar", name: "English Grammar", category: "english", summary: "Tenses, sentence building and punctuation, explained clearly." },
  { slug: "business-english", name: "Business English", category: "english", summary: "Emails, meetings, presentations and workplace vocabulary." },
  { slug: "academic-english", name: "Academic English", category: "english", summary: "Essays, reports and reading for school and university." },
  { slug: "accent-reduction", name: "Accent Reduction", category: "english", summary: "Clear pronunciation, including American and British accents." },
  { slug: "english-for-kids", name: "English for Kids", category: "english", summary: "Playful English lessons for young learners." },
  { slug: "creative-writing", name: "Creative Writing", category: "english", summary: "Stories, poems and personal writing with feedback." },
  { slug: "phonics", name: "Phonics", category: "english", summary: "Letter sounds and blending for early readers." },
  { slug: "debate", name: "Debate", category: "english", summary: "Building arguments, rebuttals and confident public speaking." },
  { slug: "legal-english", name: "Legal English", category: "english", summary: "English for law: contracts, cases and legal terms." },
  { slug: "medical-english", name: "Medical English", category: "english", summary: "English for doctors, nurses and health workers." },
  // test-prep (added 2026-11-25)
  { slug: "ielts", name: "IELTS", category: "test-prep", summary: "Listening, reading, writing and speaking for the IELTS exam." },
  { slug: "toefl", name: "TOEFL", category: "test-prep", summary: "Strategy and practice for every section of the TOEFL test." },
  { slug: "pte", name: "PTE Academic", category: "test-prep", summary: "Practice and strategy for the Pearson English test." },
  { slug: "oet", name: "OET", category: "test-prep", summary: "The English test for healthcare professionals." },
  { slug: "toeic", name: "TOEIC", category: "test-prep", summary: "Workplace English, as tested by TOEIC." },
  { slug: "celpip", name: "CELPIP", category: "test-prep", summary: "Canadian English test practice." },
  { slug: "cael", name: "CAEL", category: "test-prep", summary: "Canadian academic English test practice." },
  { slug: "cambridge-english", name: "Cambridge English (FCE, CAE)", category: "test-prep", summary: "Preparation for Cambridge B2 First and C1 Advanced." },
  { slug: "bec", name: "BEC (Business English Certificate)", category: "test-prep", summary: "Cambridge business English exam practice." },
  { slug: "languagecert", name: "LanguageCert", category: "test-prep", summary: "English certificate exam practice." },
  { slug: "ocr-english", name: "OCR English", category: "test-prep", summary: "OCR English language and literature exam practice." },
  { slug: "tefl", name: "TEFL", category: "test-prep", summary: "Training for people who want to teach English." },
  { slug: "delf-dalf", name: "DELF / DALF", category: "test-prep", summary: "French language diplomas from A1 to C2." },
  { slug: "tcf-tef", name: "TCF / TEF", category: "test-prep", summary: "French tests for study, work and immigration." },
  { slug: "tfi", name: "TFI", category: "test-prep", summary: "French test for international work." },
  { slug: "siele", name: "SIELE", category: "test-prep", summary: "Spanish language certificate preparation." },
  { slug: "torfl", name: "TORFL", category: "test-prep", summary: "Russian as a foreign language exam preparation." },
  { slug: "celpe-bras", name: "CELPE-Bras", category: "test-prep", summary: "Brazilian Portuguese proficiency exam." },
  { slug: "ciple-deple", name: "CIPLE / DEPLE", category: "test-prep", summary: "European Portuguese language exams." },
  { slug: "osd", name: "ÖSD", category: "test-prep", summary: "Austrian German language diploma." },
  { slug: "nt2", name: "NT2", category: "test-prep", summary: "Dutch as a second language exam." },
  { slug: "bjt", name: "BJT", category: "test-prep", summary: "Business Japanese proficiency test." },
  { slug: "cnavt", name: "CNAVT", category: "test-prep", summary: "Luxembourgish language certificate." },
  { slug: "yki", name: "YKI", category: "test-prep", summary: "Finnish and Swedish language proficiency test." },
  { slug: "swedex-tisus", name: "Swedex / TISUS", category: "test-prep", summary: "Swedish language exams for work and study." },
  { slug: "tys", name: "TYS", category: "test-prep", summary: "Turkish language proficiency exam." },
  { slug: "ib", name: "IB (International Baccalaureate)", category: "test-prep", summary: "IB Diploma subjects, internal assessments and exams." },
  { slug: "igcse", name: "IGCSE", category: "test-prep", summary: "International GCSE subjects and exam practice." },
  { slug: "gcse", name: "GCSE", category: "test-prep", summary: "UK GCSE subjects and exam practice." },
  { slug: "a-level", name: "A-Level", category: "test-prep", summary: "UK A-Level subjects and exam practice." },
  { slug: "concursos", name: "Concursos", category: "test-prep", summary: "Preparation for Brazilian public service exams." },
  // languages (added 2026-11-25)
  { slug: "hindi", name: "Hindi", category: "languages", summary: "Speak, read and write Hindi with a tutor, at your own level." },
  { slug: "gujarati", name: "Gujarati", category: "languages", summary: "Speak, read and write Gujarati with a tutor, at your own level." },
  { slug: "marathi", name: "Marathi", category: "languages", summary: "Speak, read and write Marathi with a tutor, at your own level." },
  { slug: "tamil", name: "Tamil", category: "languages", summary: "Speak, read and write Tamil with a tutor, at your own level." },
  { slug: "telugu", name: "Telugu", category: "languages", summary: "Speak, read and write Telugu with a tutor, at your own level." },
  { slug: "kannada", name: "Kannada", category: "languages", summary: "Speak, read and write Kannada with a tutor, at your own level." },
  { slug: "malayalam", name: "Malayalam", category: "languages", summary: "Speak, read and write Malayalam with a tutor, at your own level." },
  { slug: "bengali", name: "Bengali", category: "languages", summary: "Speak, read and write Bengali with a tutor, at your own level." },
  { slug: "punjabi", name: "Punjabi", category: "languages", summary: "Speak, read and write Punjabi with a tutor, at your own level." },
  { slug: "urdu", name: "Urdu", category: "languages", summary: "Speak, read and write Urdu with a tutor, at your own level." },
  { slug: "sanskrit", name: "Sanskrit", category: "languages", summary: "Speak, read and write Sanskrit with a tutor, at your own level." },
  { slug: "nepali", name: "Nepali", category: "languages", summary: "Speak, read and write Nepali with a tutor, at your own level." },
  { slug: "sindhi", name: "Sindhi", category: "languages", summary: "Speak, read and write Sindhi with a tutor, at your own level." },
  { slug: "sinhala", name: "Sinhala", category: "languages", summary: "Speak, read and write Sinhala with a tutor, at your own level." },
  { slug: "german", name: "German", category: "languages", summary: "Speak, read and write German with a tutor, at your own level." },
  { slug: "italian", name: "Italian", category: "languages", summary: "Speak, read and write Italian with a tutor, at your own level." },
  { slug: "portuguese", name: "Portuguese", category: "languages", summary: "Speak, read and write Portuguese with a tutor, at your own level." },
  { slug: "japanese", name: "Japanese", category: "languages", summary: "Speak, read and write Japanese with a tutor, at your own level." },
  { slug: "korean", name: "Korean", category: "languages", summary: "Speak, read and write Korean with a tutor, at your own level." },
  { slug: "arabic", name: "Arabic", category: "languages", summary: "Speak, read and write Arabic with a tutor, at your own level." },
  { slug: "russian", name: "Russian", category: "languages", summary: "Speak, read and write Russian with a tutor, at your own level." },
  { slug: "polish", name: "Polish", category: "languages", summary: "Speak, read and write Polish with a tutor, at your own level." },
  { slug: "dutch", name: "Dutch", category: "languages", summary: "Speak, read and write Dutch with a tutor, at your own level." },
  { slug: "greek", name: "Greek", category: "languages", summary: "Speak, read and write Greek with a tutor, at your own level." },
  { slug: "turkish", name: "Turkish", category: "languages", summary: "Speak, read and write Turkish with a tutor, at your own level." },
  { slug: "hebrew", name: "Hebrew", category: "languages", summary: "Speak, read and write Hebrew with a tutor, at your own level." },
  { slug: "ukrainian", name: "Ukrainian", category: "languages", summary: "Speak, read and write Ukrainian with a tutor, at your own level." },
  { slug: "czech", name: "Czech", category: "languages", summary: "Speak, read and write Czech with a tutor, at your own level." },
  { slug: "indonesian", name: "Indonesian", category: "languages", summary: "Speak, read and write Indonesian with a tutor, at your own level." },
  { slug: "norwegian", name: "Norwegian", category: "languages", summary: "Speak, read and write Norwegian with a tutor, at your own level." },
  { slug: "swedish", name: "Swedish", category: "languages", summary: "Speak, read and write Swedish with a tutor, at your own level." },
  { slug: "danish", name: "Danish", category: "languages", summary: "Speak, read and write Danish with a tutor, at your own level." },
  { slug: "vietnamese", name: "Vietnamese", category: "languages", summary: "Speak, read and write Vietnamese with a tutor, at your own level." },
  { slug: "thai", name: "Thai", category: "languages", summary: "Speak, read and write Thai with a tutor, at your own level." },
  { slug: "persian", name: "Persian (Farsi)", category: "languages", summary: "Speak, read and write Persian (Farsi) with a tutor, at your own level." },
  { slug: "dari", name: "Dari", category: "languages", summary: "Speak, read and write Dari with a tutor, at your own level." },
  { slug: "serbian", name: "Serbian", category: "languages", summary: "Speak, read and write Serbian with a tutor, at your own level." },
  { slug: "croatian", name: "Croatian", category: "languages", summary: "Speak, read and write Croatian with a tutor, at your own level." },
  { slug: "bosnian", name: "Bosnian", category: "languages", summary: "Speak, read and write Bosnian with a tutor, at your own level." },
  { slug: "slovenian", name: "Slovenian", category: "languages", summary: "Speak, read and write Slovenian with a tutor, at your own level." },
  { slug: "macedonian", name: "Macedonian", category: "languages", summary: "Speak, read and write Macedonian with a tutor, at your own level." },
  { slug: "albanian", name: "Albanian", category: "languages", summary: "Speak, read and write Albanian with a tutor, at your own level." },
  { slug: "latvian", name: "Latvian", category: "languages", summary: "Speak, read and write Latvian with a tutor, at your own level." },
  { slug: "lithuanian", name: "Lithuanian", category: "languages", summary: "Speak, read and write Lithuanian with a tutor, at your own level." },
  { slug: "icelandic", name: "Icelandic", category: "languages", summary: "Speak, read and write Icelandic with a tutor, at your own level." },
  { slug: "maltese", name: "Maltese", category: "languages", summary: "Speak, read and write Maltese with a tutor, at your own level." },
  { slug: "luxembourgish", name: "Luxembourgish", category: "languages", summary: "Speak, read and write Luxembourgish with a tutor, at your own level." },
  { slug: "catalan", name: "Catalan", category: "languages", summary: "Speak, read and write Catalan with a tutor, at your own level." },
  { slug: "basque", name: "Basque", category: "languages", summary: "Speak, read and write Basque with a tutor, at your own level." },
  { slug: "yiddish", name: "Yiddish", category: "languages", summary: "Speak, read and write Yiddish with a tutor, at your own level." },
  { slug: "armenian", name: "Armenian", category: "languages", summary: "Speak, read and write Armenian with a tutor, at your own level." },
  { slug: "georgian", name: "Georgian", category: "languages", summary: "Speak, read and write Georgian with a tutor, at your own level." },
  { slug: "azerbaijani", name: "Azerbaijani", category: "languages", summary: "Speak, read and write Azerbaijani with a tutor, at your own level." },
  { slug: "kazakh", name: "Kazakh", category: "languages", summary: "Speak, read and write Kazakh with a tutor, at your own level." },
  { slug: "mongolian", name: "Mongolian", category: "languages", summary: "Speak, read and write Mongolian with a tutor, at your own level." },
  { slug: "tibetan", name: "Tibetan", category: "languages", summary: "Speak, read and write Tibetan with a tutor, at your own level." },
  { slug: "burmese", name: "Burmese", category: "languages", summary: "Speak, read and write Burmese with a tutor, at your own level." },
  { slug: "khmer", name: "Khmer", category: "languages", summary: "Speak, read and write Khmer with a tutor, at your own level." },
  { slug: "lao", name: "Lao", category: "languages", summary: "Speak, read and write Lao with a tutor, at your own level." },
  { slug: "malay", name: "Malay", category: "languages", summary: "Speak, read and write Malay with a tutor, at your own level." },
  { slug: "tagalog", name: "Tagalog", category: "languages", summary: "Speak, read and write Tagalog with a tutor, at your own level." },
  { slug: "cebuano", name: "Cebuano", category: "languages", summary: "Speak, read and write Cebuano with a tutor, at your own level." },
  { slug: "amharic", name: "Amharic", category: "languages", summary: "Speak, read and write Amharic with a tutor, at your own level." },
  { slug: "yoruba", name: "Yoruba", category: "languages", summary: "Speak, read and write Yoruba with a tutor, at your own level." },
  { slug: "zulu", name: "Zulu", category: "languages", summary: "Speak, read and write Zulu with a tutor, at your own level." },
  { slug: "xhosa", name: "Xhosa", category: "languages", summary: "Speak, read and write Xhosa with a tutor, at your own level." },
  { slug: "afrikaans", name: "Afrikaans", category: "languages", summary: "Speak, read and write Afrikaans with a tutor, at your own level." },
  { slug: "kinyarwanda", name: "Kinyarwanda", category: "languages", summary: "Speak, read and write Kinyarwanda with a tutor, at your own level." },
  { slug: "luganda", name: "Luganda", category: "languages", summary: "Speak, read and write Luganda with a tutor, at your own level." },
  { slug: "tamazight", name: "Tamazight", category: "languages", summary: "Speak, read and write Tamazight with a tutor, at your own level." },
  { slug: "crimean-tatar", name: "Crimean Tatar", category: "languages", summary: "Speak, read and write Crimean Tatar with a tutor, at your own level." },
  { slug: "latin", name: "Latin", category: "languages", summary: "Latin grammar, translation and classical texts." },
  { slug: "ancient-greek", name: "Ancient Greek", category: "languages", summary: "Grammar and translation of classical Greek texts." },
  { slug: "sign-language", name: "Sign Language", category: "languages", summary: "Signing to communicate with deaf and hard-of-hearing people." },
  // computer-science (added 2026-11-25)
  { slug: "general-computer-science", name: "General Computer Science", category: "computer-science", summary: "How computers, programs and algorithms work." },
  { slug: "cpp", name: "C++", category: "computer-science", summary: "Pointers, memory, object-oriented code and algorithms in C++." },
  { slug: "django", name: "Django", category: "computer-science", summary: "Building web apps and APIs with Python's Django." },
  { slug: "information-technology", name: "Information Technology", category: "computer-science", summary: "Computers, software, networks and everyday digital skills." },
  { slug: "networking", name: "Networking", category: "computer-science", summary: "How networks work: TCP/IP, routing and security basics." },
  { slug: "excel", name: "Excel", category: "computer-science", summary: "Spreadsheets, formulas, charts and data analysis." },
  // social-studies (added 2026-11-25)
  { slug: "history", name: "History", category: "social-studies", summary: "Key events and ideas from ancient times to today." },
  { slug: "ancient-history", name: "Ancient History", category: "social-studies", summary: "Early civilisations: Egypt, Greece, Rome and beyond." },
  { slug: "european-history", name: "European History", category: "social-studies", summary: "Europe from the Middle Ages to the modern era." },
  { slug: "geography", name: "Geography", category: "social-studies", summary: "Places, people, climate and the physical world." },
  { slug: "social-studies-general", name: "Social Studies", category: "social-studies", summary: "Society, culture, government and citizenship." },
  { slug: "sociology", name: "Sociology", category: "social-studies", summary: "How societies, groups and institutions work." },
  { slug: "psychology", name: "Psychology", category: "social-studies", summary: "The mind, behaviour, learning and development." },
  { slug: "philosophy", name: "Philosophy", category: "social-studies", summary: "Big questions, arguments and the great thinkers." },
  { slug: "logic", name: "Logic", category: "social-studies", summary: "Reasoning, arguments and formal logic." },
  { slug: "political-science", name: "Political Science", category: "social-studies", summary: "Governments, power, policy and political ideas." },
  { slug: "law", name: "Law", category: "social-studies", summary: "Legal systems, cases and legal reasoning." },
  { slug: "criminology", name: "Criminology", category: "social-studies", summary: "Crime, its causes and society's response." },
  { slug: "criminal-justice", name: "Criminal Justice", category: "social-studies", summary: "Police, courts, corrections and how justice works." },
  { slug: "archaeology", name: "Archaeology", category: "social-studies", summary: "Studying the past through what people left behind." },
  { slug: "classical-civilisation", name: "Classical Civilisation", category: "social-studies", summary: "The culture, literature and history of Greece and Rome." },
  { slug: "religious-studies", name: "Religious Studies", category: "social-studies", summary: "World religions, beliefs and ethics." },
  { slug: "humanities", name: "Humanities", category: "social-studies", summary: "History, literature, philosophy and the arts together." },
  // arts (added 2026-11-25)
  { slug: "singing", name: "Singing", category: "arts", summary: "Voice technique, breathing and songs you love." },
  { slug: "drums", name: "Drums", category: "arts", summary: "Rhythm, technique and grooves on the drum kit." },
  { slug: "art", name: "Art", category: "arts", summary: "Painting, sketching and art techniques." },
  { slug: "acting", name: "Acting", category: "arts", summary: "Voice, movement, scenes and auditions." },
  // business (added 2026-11-25)
  { slug: "accounting", name: "Accounting", category: "business", summary: "Bookkeeping, financial statements and cost accounting." },
  { slug: "business-management", name: "Business & Management", category: "business", summary: "How organisations are run, planned and led." },
  { slug: "business-studies", name: "Business Studies", category: "business", summary: "School and college business courses and exams." },
  { slug: "macroeconomics", name: "Macroeconomics", category: "business", summary: "Growth, inflation, unemployment and government policy." },
  { slug: "microeconomics", name: "Microeconomics", category: "business", summary: "Markets, prices, supply and demand." },
  { slug: "econometrics", name: "Econometrics", category: "business", summary: "Statistics and models for economic data." },
  { slug: "cfa", name: "CFA", category: "business", summary: "Preparation for the Chartered Financial Analyst exams." },
  // engineering (added 2026-11-25)
  { slug: "general-engineering", name: "General Engineering", category: "engineering", summary: "Engineering principles, problem solving and design." },
  { slug: "mechanical-engineering", name: "Mechanical Engineering", category: "engineering", summary: "Statics, dynamics, thermodynamics and machine design." },
  { slug: "electrical-engineering", name: "Electrical Engineering", category: "engineering", summary: "Circuits, power and electrical systems." },
  { slug: "electronics", name: "Electronics", category: "engineering", summary: "Components, circuits and how devices work." },
  // health (added 2026-11-25)
  { slug: "anatomy", name: "Anatomy", category: "health", summary: "The structure of the human body." },
  { slug: "physiology", name: "Physiology", category: "health", summary: "How the body's systems work together." },
  { slug: "nursing", name: "Nursing", category: "health", summary: "Nursing theory, practice and exam preparation." },
  { slug: "pharmacology", name: "Pharmacology", category: "health", summary: "How medicines work in the body." },
  { slug: "pathology", name: "Pathology", category: "health", summary: "The causes and effects of disease." },
  { slug: "epidemiology", name: "Epidemiology", category: "health", summary: "How diseases spread in populations, and how to study it." },
  // early-years (added 2026-11-25)
  { slug: "preschool", name: "Preschool", category: "early-years", summary: "Early learning through play: letters, numbers, shapes and colours." },
  { slug: "kindergarten", name: "Kindergarten", category: "early-years", summary: "Reading readiness, early maths and classroom skills." },
  // Wider list (added 2026-12-09): music, dance, yoga & fitness, hobbies, Indian exams, more coding and engineering
  { slug: "general-music", name: "Music", category: "music", summary: "Learn music from the basics: rhythm, melody, notes and practice.", popular: true },
  { slug: "general-dance", name: "Dance", category: "dance", summary: "Rhythm, movement and choreography for every level.", popular: true },
  { slug: "maths", name: "Maths", category: "math", summary: "Maths at every level, from school to university.", popular: true },
  { slug: "general-english", name: "English", category: "english", summary: "English for school, college and everyday use.", popular: true },
  { slug: "keyboard", name: "Keyboard", category: "music", summary: "Chords, scales and songs on the keyboard." },
  { slug: "violin", name: "Violin", category: "music", summary: "Bowing, tone, scales and pieces for the violin." },
  { slug: "flute", name: "Flute", category: "music", summary: "Breath, fingering and melodies on the flute." },
  { slug: "ukulele", name: "Ukulele", category: "music", summary: "Strumming patterns, chords and songs on the ukulele." },
  { slug: "saxophone", name: "Saxophone", category: "music", summary: "Tone, technique and jazz basics on the saxophone." },
  { slug: "tabla", name: "Tabla", category: "music", summary: "Bols, taals and compositions on the tabla." },
  { slug: "harmonium", name: "Harmonium", category: "music", summary: "Swaras, ragas and accompaniment on the harmonium." },
  { slug: "sitar", name: "Sitar", category: "music", summary: "Technique, ragas and compositions on the sitar." },
  { slug: "hindustani-classical-music", name: "Hindustani Classical Music", category: "music", summary: "Swaras, ragas, taals and riyaz in the Hindustani tradition." },
  { slug: "carnatic-music", name: "Carnatic Music", category: "music", summary: "Swaras, varnams, kritis and ragas in the Carnatic tradition." },
  { slug: "western-vocals", name: "Western Vocals", category: "music", summary: "Breathing, pitch, range and performance for Western singing." },
  { slug: "music-theory", name: "Music Theory", category: "music", summary: "Notation, harmony, scales and ear training." },
  { slug: "music-production", name: "Music Production", category: "music", summary: "Recording, mixing and producing music on a computer." },
  { slug: "trinity-and-abrsm-music-exams", name: "Trinity & ABRSM Music Exams", category: "music", summary: "Grade exam pieces, scales, aural and theory." },
  { slug: "bharatanatyam", name: "Bharatanatyam", category: "dance", summary: "Adavus, mudras and abhinaya in Bharatanatyam." },
  { slug: "kathak", name: "Kathak", category: "dance", summary: "Tatkar, chakkars and expression in Kathak." },
  { slug: "bollywood-dance", name: "Bollywood Dance", category: "dance", summary: "Fun, energetic choreography to Bollywood songs." },
  { slug: "hip-hop-dance", name: "Hip Hop Dance", category: "dance", summary: "Grooves, popping, locking and freestyle." },
  { slug: "contemporary-dance", name: "Contemporary Dance", category: "dance", summary: "Floor work, flow and expressive movement." },
  { slug: "ballet", name: "Ballet", category: "dance", summary: "Positions, barre work and classical ballet technique." },
  { slug: "salsa", name: "Salsa", category: "dance", summary: "Partner work, turns and Latin rhythm." },
  { slug: "garba-and-folk-dance", name: "Garba & Folk Dance", category: "dance", summary: "Garba, dandiya and Indian folk dance steps." },
  { slug: "zumba", name: "Zumba", category: "dance", summary: "Dance fitness to Latin and world music." },
  { slug: "yoga", name: "Yoga", category: "fitness", summary: "Asanas, pranayama and flexibility for body and mind.", popular: true },
  { slug: "meditation", name: "Meditation", category: "fitness", summary: "Mindfulness, breathing and focus practice." },
  { slug: "pilates", name: "Pilates", category: "fitness", summary: "Core strength, posture and controlled movement." },
  { slug: "fitness-training", name: "Fitness Training", category: "fitness", summary: "Strength, cardio and personal workout plans." },
  { slug: "aerobics", name: "Aerobics", category: "fitness", summary: "Cardio routines for stamina and fitness." },
  { slug: "martial-arts", name: "Martial Arts", category: "fitness", summary: "Discipline, technique and self-defence." },
  { slug: "karate", name: "Karate", category: "fitness", summary: "Kata, kumite and belt preparation." },
  { slug: "taekwondo", name: "Taekwondo", category: "fitness", summary: "Kicks, forms and sparring." },
  { slug: "self-defense", name: "Self Defense", category: "fitness", summary: "Practical skills to stay safe." },
  { slug: "swimming", name: "Swimming", category: "fitness", summary: "Strokes, breathing and water confidence." },
  { slug: "cricket-coaching", name: "Cricket Coaching", category: "fitness", summary: "Batting, bowling and fielding skills." },
  { slug: "badminton", name: "Badminton", category: "fitness", summary: "Footwork, strokes and game play." },
  { slug: "nutrition-and-diet", name: "Nutrition & Diet", category: "fitness", summary: "Healthy eating plans and nutrition basics." },
  { slug: "chess", name: "Chess", category: "hobbies", summary: "Openings, tactics and endgames for every rating.", popular: true },
  { slug: "cooking", name: "Cooking", category: "hobbies", summary: "Recipes, techniques and everyday cooking." },
  { slug: "baking", name: "Baking", category: "hobbies", summary: "Cakes, breads and pastries from scratch." },
  { slug: "photography", name: "Photography", category: "hobbies", summary: "Camera settings, composition and editing." },
  { slug: "calligraphy", name: "Calligraphy", category: "hobbies", summary: "Lettering styles, pens and beautiful writing." },
  { slug: "handwriting-improvement", name: "Handwriting Improvement", category: "hobbies", summary: "Neat, fast and legible handwriting." },
  { slug: "public-speaking", name: "Public Speaking", category: "hobbies", summary: "Confidence, structure and delivery when speaking." },
  { slug: "communication-skills", name: "Communication Skills", category: "hobbies", summary: "Speaking, listening and writing clearly." },
  { slug: "personality-development", name: "Personality Development", category: "hobbies", summary: "Confidence, etiquette and soft skills." },
  { slug: "interview-preparation", name: "Interview Preparation", category: "hobbies", summary: "Answers, mock interviews and confidence." },
  { slug: "sewing-and-embroidery", name: "Sewing & Embroidery", category: "hobbies", summary: "Stitching, tailoring and embroidery." },
  { slug: "mehndi-design", name: "Mehndi Design", category: "hobbies", summary: "Henna patterns from simple to bridal." },
  { slug: "driving-theory", name: "Driving Theory", category: "hobbies", summary: "Road rules and theory test preparation." },
  { slug: "art-and-craft", name: "Art and Craft", category: "arts", summary: "Creative projects with paper, colour and craft." },
  { slug: "painting", name: "Painting", category: "arts", summary: "Watercolour, acrylic and oil painting." },
  { slug: "sketching", name: "Sketching", category: "arts", summary: "Pencil drawing, shading and perspective." },
  { slug: "graphic-design", name: "Graphic Design", category: "arts", summary: "Layout, typography and design tools." },
  { slug: "adobe-photoshop", name: "Adobe Photoshop", category: "arts", summary: "Photo editing, retouching and design in Photoshop." },
  { slug: "video-editing", name: "Video Editing", category: "arts", summary: "Cutting, effects and storytelling in video." },
  { slug: "animation", name: "Animation", category: "arts", summary: "2D and 3D animation basics." },
  { slug: "fashion-design", name: "Fashion Design", category: "arts", summary: "Sketching, fabrics and garment design." },
  { slug: "interior-design", name: "Interior Design", category: "arts", summary: "Space planning, colour and decor." },
  { slug: "programming", name: "Programming", category: "computer-science", summary: "Programming basics and problem solving in any language." },
  { slug: "c-programming", name: "C Programming", category: "computer-science", summary: "Pointers, memory and the C language." },
  { slug: "csharp", name: "C#", category: "computer-science", summary: "C# and object-oriented programming." },
  { slug: "dotnet", name: ".NET", category: "computer-science", summary: "Building apps with .NET and ASP.NET." },
  { slug: "javascript", name: "JavaScript", category: "computer-science", summary: "The language of the web, from basics to async.", popular: true },
  { slug: "jquery", name: "jQuery", category: "computer-science", summary: "DOM, events and effects with jQuery." },
  { slug: "html-and-css", name: "HTML & CSS", category: "computer-science", summary: "Building and styling web pages." },
  { slug: "react", name: "React", category: "computer-science", summary: "Components, hooks and modern front-end apps." },
  { slug: "node-js", name: "Node.js", category: "computer-science", summary: "Back-end JavaScript, APIs and servers." },
  { slug: "php", name: "PHP", category: "computer-science", summary: "Server-side web development with PHP." },
  { slug: "r-programming", name: "R Programming", category: "computer-science", summary: "Data analysis and statistics in R." },
  { slug: "sql", name: "SQL", category: "computer-science", summary: "Queries, joins and database design." },
  { slug: "dbms", name: "DBMS", category: "computer-science", summary: "Database concepts, normalisation and transactions." },
  { slug: "algorithms-and-data-structures", name: "Algorithms & Data Structures", category: "computer-science", summary: "Arrays, trees, graphs, sorting and complexity." },
  { slug: "operating-systems", name: "Operating Systems", category: "computer-science", summary: "Processes, memory, scheduling and file systems." },
  { slug: "machine-learning", name: "Machine Learning", category: "computer-science", summary: "Models, training and evaluation." },
  { slug: "data-science", name: "Data Science", category: "computer-science", summary: "Data cleaning, analysis and visualisation." },
  { slug: "artificial-intelligence", name: "Artificial Intelligence", category: "computer-science", summary: "Search, reasoning, neural networks and AI basics." },
  { slug: "android-development", name: "Android Development", category: "computer-science", summary: "Building Android apps with Kotlin and Java." },
  { slug: "ios-development", name: "iOS Development", category: "computer-science", summary: "Building iPhone apps with Swift." },
  { slug: "cloud-computing", name: "Cloud Computing", category: "computer-science", summary: "AWS, Azure and cloud basics." },
  { slug: "cyber-security", name: "Cyber Security", category: "computer-science", summary: "Security basics, ethical hacking and networks." },
  { slug: "selenium-webdriver", name: "Selenium WebDriver", category: "computer-science", summary: "Automated web testing with Selenium." },
  { slug: "software-testing", name: "Software Testing", category: "computer-science", summary: "Manual and automated testing." },
  { slug: "computer-basics", name: "Computer Basics", category: "computer-science", summary: "Using a computer, the internet and email." },
  { slug: "ms-office", name: "MS Office", category: "computer-science", summary: "Word, Excel and PowerPoint skills." },
  { slug: "tally", name: "Tally", category: "computer-science", summary: "Accounting and GST in Tally." },
  { slug: "scratch-coding-for-kids", name: "Scratch Coding for Kids", category: "computer-science", summary: "Fun first steps in coding with Scratch." },
  { slug: "civil-engineering", name: "Civil Engineering", category: "engineering", summary: "Structures, surveying and construction." },
  { slug: "chemical-engineering", name: "Chemical Engineering", category: "engineering", summary: "Process design, mass and heat transfer." },
  { slug: "basic-electronics", name: "Basic Electronics", category: "engineering", summary: "Circuits, components and measurements." },
  { slug: "analog-electronics", name: "Analog Electronics", category: "engineering", summary: "Amplifiers, op-amps and analog circuits." },
  { slug: "digital-electronics", name: "Digital Electronics", category: "engineering", summary: "Logic gates, flip-flops and digital design." },
  { slug: "control-systems", name: "Control Systems", category: "engineering", summary: "Feedback, stability and system response." },
  { slug: "signals-and-systems", name: "Signals and Systems", category: "engineering", summary: "Transforms, filters and system analysis." },
  { slug: "engineering-mechanics", name: "Engineering Mechanics", category: "engineering", summary: "Statics, dynamics and forces." },
  { slug: "fluid-mechanics", name: "Fluid Mechanics", category: "engineering", summary: "Fluid statics, flow and pressure." },
  { slug: "strength-of-materials", name: "Strength of Materials", category: "engineering", summary: "Stress, strain, bending and torsion." },
  { slug: "thermodynamics", name: "Thermodynamics", category: "engineering", summary: "Laws, cycles and energy transfer." },
  { slug: "engineering-drawing", name: "Engineering Drawing", category: "engineering", summary: "Projections, sections and technical drawing." },
  { slug: "autocad", name: "AutoCAD", category: "engineering", summary: "2D drafting and 3D modelling in AutoCAD." },
  { slug: "solidworks", name: "SolidWorks", category: "engineering", summary: "3D CAD modelling and assemblies." },
  { slug: "accountancy", name: "Accountancy", category: "business", summary: "Journal, ledger, final accounts and school accountancy." },
  { slug: "commerce", name: "Commerce", category: "business", summary: "Commerce subjects for school and college." },
  { slug: "financial-management", name: "Financial Management", category: "business", summary: "Capital budgeting, cost of capital and finance decisions." },
  { slug: "cost-accounting", name: "Cost Accounting", category: "business", summary: "Costing methods, budgets and variance." },
  { slug: "auditing", name: "Auditing", category: "business", summary: "Audit process, evidence and reporting." },
  { slug: "taxation", name: "Taxation", category: "business", summary: "Direct and indirect tax basics, including GST." },
  { slug: "income-tax", name: "Income Tax", category: "business", summary: "Heads of income, deductions and returns." },
  { slug: "company-law", name: "Company Law", category: "business", summary: "Companies Act, directors and compliance." },
  { slug: "marketing", name: "Marketing", category: "business", summary: "Market research, branding and strategy." },
  { slug: "digital-marketing", name: "Digital Marketing", category: "business", summary: "SEO, social media and online ads." },
  { slug: "human-resource-management", name: "Human Resource Management", category: "business", summary: "Recruitment, training and HR practice." },
  { slug: "stock-market-trading", name: "Stock Market Trading", category: "business", summary: "Shares, charts and investing basics." },
  { slug: "chartered-accountancy-ca", name: "Chartered Accountancy (CA)", category: "business", summary: "CA Foundation, Intermediate and Final." },
  { slug: "company-secretary-cs", name: "Company Secretary (CS)", category: "business", summary: "CS Executive and Professional." },
  { slug: "cma", name: "CMA", category: "business", summary: "Cost and management accounting exams." },
  { slug: "zoology", name: "Zoology", category: "science", summary: "Animal biology, classification and physiology." },
  { slug: "botany", name: "Botany", category: "science", summary: "Plant biology, anatomy and physiology." },
  { slug: "biotechnology", name: "Biotechnology", category: "science", summary: "Genetic engineering, cell culture and bioprocess." },
  { slug: "environmental-science", name: "Environmental Science", category: "science", summary: "Ecosystems, pollution and sustainability." },
  { slug: "astronomy", name: "Astronomy", category: "science", summary: "Stars, planets and the universe." },
  { slug: "trigonometry", name: "Trigonometry", category: "math", summary: "Ratios, identities and graphs." },
  { slug: "linear-algebra", name: "Linear Algebra", category: "math", summary: "Vectors, matrices and linear maps." },
  { slug: "vedic-maths", name: "Vedic Maths", category: "math", summary: "Fast mental calculation tricks." },
  { slug: "abacus", name: "Abacus", category: "math", summary: "Mental arithmetic with the abacus." },
  { slug: "spoken-english", name: "Spoken English", category: "english", summary: "Fluent, confident everyday English conversation.", popular: true },
  { slug: "academic-writing", name: "Academic Writing", category: "english", summary: "Essays, research papers and citations." },
  { slug: "jee-main-and-advanced", name: "JEE (Main & Advanced)", category: "test-prep", summary: "Physics, chemistry and maths for JEE.", popular: true },
  { slug: "neet", name: "NEET", category: "test-prep", summary: "Physics, chemistry and biology for NEET.", popular: true },
  { slug: "cbse", name: "CBSE", category: "test-prep", summary: "Board-exam tutoring for CBSE classes." },
  { slug: "icse", name: "ICSE", category: "test-prep", summary: "Board-exam tutoring for ICSE and ISC." },
  { slug: "state-board", name: "State Board", category: "test-prep", summary: "Tutoring for state board syllabi, including GSEB." },
  { slug: "upsc", name: "UPSC", category: "test-prep", summary: "Prelims, mains and interview preparation." },
  { slug: "gate", name: "GATE", category: "test-prep", summary: "Engineering subjects for GATE." },
  { slug: "cat", name: "CAT", category: "test-prep", summary: "Quant, verbal and logical reasoning for CAT." },
  { slug: "gmat", name: "GMAT", category: "test-prep", summary: "Quant, verbal and data insights for GMAT." },
  { slug: "cuet", name: "CUET", category: "test-prep", summary: "Domain subjects and general test for CUET." },
  { slug: "olympiads", name: "Olympiads", category: "test-prep", summary: "Maths and science olympiad preparation." },
  { slug: "bank-and-ssc-exams", name: "Bank & SSC Exams", category: "test-prep", summary: "Reasoning, quant and English for bank and SSC exams." },
  { slug: "nda", name: "NDA", category: "test-prep", summary: "Maths and general ability for NDA." },
  { slug: "duolingo-english-test", name: "Duolingo English Test", category: "test-prep", summary: "Practice and strategy for the Duolingo English Test." },
  { slug: "civics", name: "Civics", category: "social-studies", summary: "Constitution, rights and government." },
  { slug: "anthropology", name: "Anthropology", category: "social-studies", summary: "Human societies, cultures and evolution." },
  { slug: "pharmacy", name: "Pharmacy", category: "health", summary: "Pharmaceutics, pharmacology and pharmacy exams." },
  { slug: "mbbs-subjects", name: "MBBS Subjects", category: "health", summary: "Tutoring across MBBS subjects." },
  { slug: "dental-subjects", name: "Dental Subjects", category: "health", summary: "Tutoring across BDS subjects." },
  { slug: "homework-help", name: "Homework Help", category: "learning-support", summary: "Help with daily homework in any subject.", popular: true },
  { slug: "special-education", name: "Special Education", category: "learning-support", summary: "Support for learners with special needs." },
  { slug: "nursery-rhymes-and-phonics", name: "Nursery Rhymes & Phonics", category: "early-years", summary: "Songs, sounds and early reading for little ones." },
];

export interface Catalog {
  /** Subject areas shown on the site, in display order (hidden areas left out). */
  categories: SubjectCategory[];
  /** Subjects shown on the site: not hidden and inside a shown area, in display order. */
  subjects: Subject[];
  /** Every area and subject, hidden ones included (admin lists). */
  allCategories: SubjectCategory[];
  allSubjects: Subject[];
  /** Lookups over every subject and area, hidden ones included, so old bookings and profiles still show a name. */
  bySlug: Record<string, Subject>;
  categoryBySlug: Record<string, SubjectCategory>;
  /** Shown topics per shown area, over the whole catalog (also when only part of it was sent). */
  counts: Record<string, number>;
  /** All shown topics. */
  total: number;
  /** Only part of the topics are here: search the rest with /api/subjects (see useSubjectSearch). */
  partial: boolean;
}

/** The line a sub-category shows when it has no summary of its own (most of the long list). Not sent over the wire. */
export const defaultSummary = (name: string) => `Learn ${name} with a private tutor, online or in person.`;

export function buildCatalog(categories: SubjectCategory[], rawSubjects: Subject[], counts?: Record<string, number>): Catalog {
  const subjects = rawSubjects.map((s) => (s.summary ? s : { ...s, summary: defaultSummary(s.name) }));
  const shownAreas = categories.filter((c) => !c.hidden);
  // Subjects follow their area's order, then their own (grouped in one pass: there can be thousands).
  const byArea = new Map<string, Subject[]>(shownAreas.map((c) => [c.slug, []]));
  for (const s of subjects) if (!s.hidden) byArea.get(s.category)?.push(s);
  const shown = shownAreas.flatMap((c) => byArea.get(c.slug)!);
  const areaCounts = counts ?? Object.fromEntries(shownAreas.map((c) => [c.slug, byArea.get(c.slug)!.length]));
  return {
    categories: shownAreas,
    subjects: shown,
    allCategories: categories,
    allSubjects: subjects,
    bySlug: Object.fromEntries(subjects.map((s) => [s.slug, s])),
    categoryBySlug: Object.fromEntries(categories.map((c) => [c.slug, c])),
    counts: areaCounts,
    total: shownAreas.reduce((n, c) => n + (areaCounts[c.slug] ?? 0), 0),
    partial: !!counts,
  };
}

/** Topics fetched from /api/subjects that the partial catalog didn't include, so their names still show. */
const found = new Map<string, Subject>();

export function rememberSubjects(list: Subject[]): void {
  for (const s of list) found.set(s.slug, s);
}

/** "quantum-field-theory" → "Quantum Field Theory": the last resort for a topic whose name isn't loaded. */
const nameFromSlug = (slug: string) => slug.split("-").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

/** What a new site starts with: the full starter list. */
export const DEFAULT_SUBJECT_CATEGORIES: SubjectCategory[] = STARTER_SUBJECT_CATEGORIES;
export const DEFAULT_SUBJECTS: Subject[] = STARTER_SUBJECTS;

export const DEFAULT_CATALOG: Catalog = buildCatalog(DEFAULT_SUBJECT_CATEGORIES, DEFAULT_SUBJECTS);

let live: Catalog = DEFAULT_CATALOG;

/** Called by the store whenever the catalog changes (and when it loads). */
export function setLiveCatalog(catalog: Catalog): void {
  live = catalog;
}

/** The current catalog, for code outside React components. Components should use `useCatalog()`. */
export function getCatalog(): Catalog {
  return live;
}

export function getSubject(slug: string): Subject | undefined {
  return live.bySlug[slug] ?? found.get(slug);
}

export function subjectName(slug: string): string {
  return getSubject(slug)?.name ?? (live.partial ? nameFromSlug(slug) : slug);
}

export function categoryName(slug: string): string {
  return live.categoryBySlug[slug]?.name ?? slug;
}

/** Shown subjects grouped by shown area, ready for a grouped dropdown. */
export function subjectGroups(catalog: Catalog): { label: string; options: { value: string; label: string }[] }[] {
  return catalog.categories
    .map((c) => ({ label: c.name, options: catalog.subjects.filter((s) => s.category === c.slug).map((s) => ({ value: s.slug, label: s.name })) }))
    .filter((g) => g.options.length > 0);
}

/** "Music & Arts" → "music-arts". */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

export const GRADES: { value: Grade; label: string; level: Level }[] = [
  { value: "K", label: "Kindergarten", level: "elementary" },
  { value: "1", label: "1st grade", level: "elementary" },
  { value: "2", label: "2nd grade", level: "elementary" },
  { value: "3", label: "3rd grade", level: "elementary" },
  { value: "4", label: "4th grade", level: "elementary" },
  { value: "5", label: "5th grade", level: "elementary" },
  { value: "6", label: "6th grade", level: "middle" },
  { value: "7", label: "7th grade", level: "middle" },
  { value: "8", label: "8th grade", level: "middle" },
  { value: "9", label: "9th grade", level: "high" },
  { value: "10", label: "10th grade", level: "high" },
  { value: "11", label: "11th grade", level: "high" },
  { value: "12", label: "12th grade", level: "high" },
  { value: "college", label: "College", level: "college" },
  { value: "adult", label: "Adult learner", level: "adult" },
];

export const GRADE_LABEL: Record<Grade, string> = Object.fromEntries(GRADES.map((g) => [g.value, g.label])) as Record<Grade, string>;

export function gradeToLevel(grade: Grade): Level {
  return GRADES.find((g) => g.value === grade)?.level ?? "high";
}

export const LEVELS: { value: Level; label: string; short: string }[] = [
  { value: "elementary", label: "Elementary (K–5)", short: "Elementary" },
  { value: "middle", label: "Middle school (6–8)", short: "Middle school" },
  { value: "high", label: "High school (9–12)", short: "High school" },
  { value: "college", label: "College", short: "College" },
  { value: "adult", label: "Adult learners", short: "Adult" },
];

export const LEVEL_LABEL: Record<Level, string> = Object.fromEntries(LEVELS.map((l) => [l.value, l.short])) as Record<Level, string>;

export const MODE_LABEL: Record<TeachingMode, string> = {
  online: "Online",
  in_person: "In person",
};

export const TUTOR_CATEGORIES: { value: TutorCategory; label: string }[] = [
  { value: "certified_teacher", label: "Certified teacher" },
  { value: "subject_expert", label: "Subject expert" },
  { value: "test_prep_specialist", label: "Test prep specialist" },
  { value: "graduate_student", label: "Graduate student" },
  { value: "learning_specialist", label: "Learning specialist" },
];

export const TUTOR_CATEGORY_LABEL: Record<TutorCategory, string> = Object.fromEntries(
  TUTOR_CATEGORIES.map((c) => [c.value, c.label]),
) as Record<TutorCategory, string>;

export const LEARNING_SUPPORT = ["ADHD", "Dyslexia", "Autism spectrum", "Gifted & talented", "English learners", "Test anxiety"];

/** Languages tutors teach in and learners look for, most used first (LanguagePicker shows the first ones as chips). */
export const LANGUAGES = ["English", "Hindi", "Gujarati", "Marathi", "Tamil", "Telugu", "Kannada", "Malayalam", "Bengali", "Punjabi", "Urdu", "Spanish", "French", "German", "Arabic", "Mandarin", "Nepali", "Sindhi", "Sinhala", "Italian", "Portuguese", "Japanese", "Korean", "Russian", "Polish", "Dutch", "Greek", "Turkish", "Hebrew", "Ukrainian", "Czech", "Indonesian", "Norwegian", "Swedish", "Danish", "Vietnamese", "Thai", "Persian (Farsi)", "Dari", "Serbian", "Croatian", "Bosnian", "Slovenian", "Macedonian", "Albanian", "Latvian", "Lithuanian", "Icelandic", "Maltese", "Luxembourgish", "Catalan", "Basque", "Yiddish", "Armenian", "Georgian", "Azerbaijani", "Kazakh", "Mongolian", "Tibetan", "Burmese", "Khmer", "Lao", "Malay", "Tagalog", "Cebuano", "Amharic", "Yoruba", "Zulu", "Xhosa", "Afrikaans", "Kinyarwanda", "Luganda", "Tamazight", "Crimean Tatar", "Sign Language"];

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const TIMES_OF_DAY = [
  { value: "morning", label: "Morning", range: "8 AM – 12 PM", start: 8, end: 12 },
  { value: "afternoon", label: "Afternoon", range: "12 PM – 5 PM", start: 12, end: 17 },
  { value: "evening", label: "Evening", range: "5 PM – 9 PM", start: 17, end: 21 },
] as const;

export const US_TIMEZONES = [
  { value: "America/New_York", label: "Eastern Time (ET)" },
  { value: "America/Chicago", label: "Central Time (CT)" },
  { value: "America/Denver", label: "Mountain Time (MT)" },
  { value: "America/Phoenix", label: "Arizona (MST)" },
  { value: "America/Los_Angeles", label: "Pacific Time (PT)" },
  { value: "America/Anchorage", label: "Alaska Time (AKT)" },
  { value: "Pacific/Honolulu", label: "Hawaii Time (HT)" },
];

export const US_STATES: { value: string; label: string }[] = [
  ["AL", "Alabama"], ["AK", "Alaska"], ["AZ", "Arizona"], ["AR", "Arkansas"], ["CA", "California"],
  ["CO", "Colorado"], ["CT", "Connecticut"], ["DE", "Delaware"], ["DC", "District of Columbia"], ["FL", "Florida"],
  ["GA", "Georgia"], ["HI", "Hawaii"], ["ID", "Idaho"], ["IL", "Illinois"], ["IN", "Indiana"], ["IA", "Iowa"],
  ["KS", "Kansas"], ["KY", "Kentucky"], ["LA", "Louisiana"], ["ME", "Maine"], ["MD", "Maryland"],
  ["MA", "Massachusetts"], ["MI", "Michigan"], ["MN", "Minnesota"], ["MS", "Mississippi"], ["MO", "Missouri"],
  ["MT", "Montana"], ["NE", "Nebraska"], ["NV", "Nevada"], ["NH", "New Hampshire"], ["NJ", "New Jersey"],
  ["NM", "New Mexico"], ["NY", "New York"], ["NC", "North Carolina"], ["ND", "North Dakota"], ["OH", "Ohio"],
  ["OK", "Oklahoma"], ["OR", "Oregon"], ["PA", "Pennsylvania"], ["RI", "Rhode Island"], ["SC", "South Carolina"],
  ["SD", "South Dakota"], ["TN", "Tennessee"], ["TX", "Texas"], ["UT", "Utah"], ["VT", "Vermont"],
  ["VA", "Virginia"], ["WA", "Washington"], ["WV", "West Virginia"], ["WI", "Wisconsin"], ["WY", "Wyoming"],
].map(([value, label]) => ({ value, label }));
