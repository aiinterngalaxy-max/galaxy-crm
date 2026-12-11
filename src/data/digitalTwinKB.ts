/**
 * Digital Twin knowledge base — how Krish pitches and answers questions.
 *
 * EVERY entry here is a DRAFT written from Krish's own files (the CEO repo's
 * Qualification_Script_Vishakha.md, Meta_Carousel_HomeAutomation_Questions.md
 * and the CEO brief), not transcribed from Krish speaking. The twin shows
 * these as "draft" until Krish approves them; answers he gives through the
 * unanswered-questions queue (Firestore `dtQuestions`) are merged in as
 * approved on top of these.
 *
 * Deliberately NOT here: anything financial or management-only (EBITDA,
 * valuation, salaries, margins, AMC economics, bank details). This file ships
 * in the browser bundle to every role, so only sales-safe facts belong in it.
 *
 * Rules for editing: never invent a price, spec, timeline or warranty term.
 * If a fact is not in Krish's files, leave it out — the twin will queue the
 * question for him instead, which is the point.
 */

export type DTCategory = 'pitch' | 'technical' | 'products' | 'objections' | 'process'

export interface DTEntry {
  id: string
  category: DTCategory
  question: string
  answer: string
  tags: string[]
  /** Where the draft came from, so Krish can check it against the original. */
  source: string
  /** 'draft' = written from files, awaiting Krish. 'approved' = Krish said so. */
  status: 'draft' | 'approved'
}

export const DT_CATEGORY_LABEL: Record<DTCategory, string> = {
  pitch: 'Pitch',
  technical: 'Technical',
  products: 'Products',
  objections: 'Objections',
  process: 'Sales process',
}

const QS = 'Qualification_Script_Vishakha.md'
const CAR = 'Meta_Carousel_HomeAutomation_Questions.md'
const BRIEF = 'GALAXY_CEO_PROMPT.md (sales-safe parts only)'

export const DT_KB: DTEntry[] = [
  // ── Pitch ────────────────────────────────────────────────────────────────
  {
    id: 'pitch-who-we-are',
    category: 'pitch',
    question: 'Who is Galaxy Home Automation and what do you sell?',
    answer:
      'Galaxy Home Automation is a Mumbai company (Goregaon East). We sell premium home automation: smart switches, LCD touch panels, curtain motors, smart locks, WiFi, fibre and cameras, installed as one integrated system. We work with real-estate developers, HNI homeowners and interior designers. 250+ homes are already live on our systems, including 100+ in NVM and several Lodha projects.',
    tags: ['about', 'company', 'who', 'sell', 'products', 'galaxy', 'intro', 'homes', 'installed', 'nvm', 'lodha'],
    source: BRIEF,
    status: 'draft',
  },
  {
    id: 'pitch-why-galaxy',
    category: 'pitch',
    question: 'Why should I choose Galaxy over other home automation companies?',
    answer:
      "Three things. One: a 5-year replacement warranty on our own brands, which nobody else in Mumbai offers, so we control the supply and we honour it. Two: 250+ homes already running, so this is proven, not a pilot. Three: we are typically 15–30% below comparable premium brands for the same scope. And we give one itemised quote for the whole home, with no surprise line items on install day.",
    tags: ['why', 'choose', 'better', 'different', 'competitor', 'usp', 'advantage', 'warranty', 'price', 'compare'],
    source: `${CAR}; ${QS}`,
    status: 'draft',
  },
  {
    id: 'pitch-own-brands',
    category: 'pitch',
    question: 'Are these your own brands? What about vendor lock-in?',
    answer:
      'Yes. Elysia and Vitrum are our own brands, which is why we can back them with a 5-year replacement warranty and control the supply. You are not dependent on an importer who may disappear.',
    tags: ['own', 'brand', 'brands', 'elysia', 'vitrum', 'lock-in', 'vendor', 'importer', 'supply'],
    source: CAR,
    status: 'draft',
  },
  {
    id: 'pitch-who-buys',
    category: 'pitch',
    question: 'Who is the typical Galaxy customer?',
    answer:
      "Two groups. Real-estate developers, who specify Galaxy as part of the apartment package (Lodha-type luxury projects, mid-market builders like NVM), and individual premium homeowners and their interior designers in Mumbai/MMR. Flat buyers live with the system for 20 years, so the developer is choosing for them. That is why warranty and after-sales matter so much.",
    tags: ['customer', 'client', 'buyer', 'developer', 'builder', 'hnI', 'homeowner', 'interior', 'designer', 'target', 'icp'],
    source: BRIEF,
    status: 'draft',
  },

  // ── Technical ────────────────────────────────────────────────────────────
  {
    id: 'tech-wired-vs-wireless',
    category: 'technical',
    question: 'Should I go wired or wireless?',
    answer:
      "Depends on the stage of your home. Wired can cost 2–3x more and only makes sense during construction. For a finished home, a good wireless retrofit gives you about 90% of the magic without breaking walls. Anyone who pushes one option for every home is selling, not advising. We do both and tell you which one fits your home.",
    tags: ['wired', 'wireless', 'retrofit', 'wiring', 'construction', 'existing', 'finished', 'walls', 'cost', 'difference'],
    source: CAR,
    status: 'draft',
  },
  {
    id: 'tech-wifi-vs-zigbee',
    category: 'technical',
    question: 'What is the difference between the WiFi and Zigbee versions?',
    answer:
      "Both Elysia and Vitrum come in WiFi and Zigbee variants, at different price points. I do not have the detailed technical comparison written down, so for a customer-specific recommendation, take it to the site visit or ask Krish.",
    tags: ['wifi', 'zigbee', 'wi-fi', 'protocol', 'difference', 'variant', 'mesh', 'hub', 'technology'],
    source: BRIEF,
    status: 'draft',
  },
  {
    id: 'tech-power-cut-internet',
    category: 'technical',
    question: 'Will my lights and switches still work if the internet or power goes down?',
    answer:
      "Galaxy switches always work as normal switches, by hand, with or without internet. The wall should never stop being a wall. Cloud-only systems can leave you tapping a dead app, which is exactly what we avoid. This is Mumbai, fluctuations happen.",
    tags: ['power', 'cut', 'internet', 'wifi', 'down', 'offline', 'outage', 'manual', 'work', 'fluctuation', 'app'],
    source: CAR,
    status: 'draft',
  },
  {
    id: 'tech-one-app',
    category: 'technical',
    question: 'Will everything run from one app?',
    answer:
      "Yes. Lights, switches, curtains, locks and cameras are integrated into one system, one app, and one scene can run the whole house. The most common regret in beginner smart homes is three separate apps that do not talk to each other. We avoid that.",
    tags: ['app', 'one', 'single', 'integrated', 'integration', 'scene', 'control', 'lights', 'locks', 'cameras', 'curtains'],
    source: CAR,
    status: 'draft',
  },
  {
    id: 'tech-what-can-it-control',
    category: 'technical',
    question: 'What can Galaxy automate in a home?',
    answer:
      "Switches and lighting, LCD touch panels, curtain motors, smart locks, WiFi and fibre, and cameras and security, all in one integrated system. Scope can be one area or the full home.",
    tags: ['automate', 'control', 'features', 'what', 'lighting', 'curtain', 'lock', 'camera', 'security', 'panel', 'lcd', 'scope'],
    source: BRIEF,
    status: 'draft',
  },

  // ── Products ─────────────────────────────────────────────────────────────
  {
    id: 'prod-elysia-vs-vitrum',
    category: 'products',
    question: 'What is the difference between Elysia and Vitrum?',
    answer:
      "Elysia is our premium range, the one that goes into luxury developments. Vitrum is the Value Series: a full smart home at a tighter specification. Both are available in WiFi and Zigbee. Position Vitrum as a Value Series, never as 'budget'. The choice should follow the client's finish level and budget, and the site visit shows the exact fit.",
    tags: ['elysia', 'vitrum', 'difference', 'premium', 'value', 'series', 'range', 'which', 'compare', 'budget'],
    source: BRIEF,
    status: 'draft',
  },
  {
    id: 'prod-indicative-price',
    category: 'products',
    question: 'How much does a Galaxy switch cost?',
    answer:
      "Indicatively, Elysia starts around ₹8,500 per switch and Vitrum around ₹5,200 per switch. Treat these as ballpark only, not a quote. A real price depends on the home, so we give one fixed itemised quote after a free site visit rather than guessing.",
    tags: ['price', 'cost', 'rate', 'switch', 'how much', 'elysia', 'vitrum', 'per', 'quote', 'budget', 'expensive'],
    source: BRIEF,
    status: 'draft',
  },
  {
    id: 'prod-quote-itemised',
    category: 'products',
    question: 'Will the quotation be all-inclusive or will there be hidden extras?',
    answer:
      "One itemised quote for the whole home. No surprise line items on install day. Beware of low per-room teasers that balloon later with hubs, wiring and extras. Ask any company, including us, for one fixed itemised quote for the entire home.",
    tags: ['quote', 'quotation', 'hidden', 'extra', 'extras', 'itemised', 'all-inclusive', 'total', 'price', 'charges'],
    source: CAR,
    status: 'draft',
  },

  // ── Objections ───────────────────────────────────────────────────────────
  {
    id: 'obj-too-expensive',
    category: 'objections',
    question: "It's too expensive. What is the cost?",
    answer:
      "Totally fair question. We have a Value Series and a Premium range, so there is a fit for most budgets, and we are typically 15–30% below comparable premium brands, with a 5-year warranty nobody else offers. The site visit will show you exact options. Shall I book it?",
    tags: ['expensive', 'costly', 'price', 'cost', 'budget', 'cheap', 'high', 'afford', 'discount', 'objection'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'obj-just-send-quote',
    category: 'objections',
    question: 'Just send me a quotation or price list.',
    answer:
      "Of course, but every home is different, so a real quote needs a 15-minute look at the space, otherwise I would be guessing and you would overpay. Our specialist visit is free and you will get an exact quote. Thursday or Saturday?",
    tags: ['send', 'quotation', 'quote', 'price list', 'whatsapp', 'pricelist', 'catalogue', 'objection', 'visit'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'obj-what-if-company-shuts',
    category: 'objections',
    question: 'What happens in year 3 if a panel fails or your company is gone?',
    answer:
      "That is the question that protects your money. Smart-home brands do shut down and cheap imports leave you with no one to call. Galaxy gives a 5-year replacement warranty on our own brands, so we control the supply and we honour it, and 250+ Mumbai homes are already on it.",
    tags: ['warranty', 'year', 'fails', 'fail', 'shut', 'company', 'vanish', 'after', 'sales', 'support', 'replacement', 'risk', 'break', 'broken'],
    source: CAR,
    status: 'draft',
  },
  {
    id: 'obj-just-exploring',
    category: 'objections',
    question: "I'm just exploring, not ready yet.",
    answer:
      "No problem. Ask when the home stage is: civil work, interiors starting, or ready to move in. If interiors are 3–6 months away, mark them as nurture and follow up in 2 weeks. If there is no home or timeline yet, close politely and do not chase.",
    tags: ['exploring', 'later', 'not ready', 'thinking', 'maybe', 'cold', 'nurture', 'timeline', 'stage'],
    source: QS,
    status: 'draft',
  },

  // ── Sales process ────────────────────────────────────────────────────────
  {
    id: 'proc-first-call-opening',
    category: 'process',
    question: 'How should I open a first call with a lead?',
    answer:
      "Be quick and ask permission: \"Hi, am I speaking with ___? This is ___ from Galaxy Home Automation. You enquired about smart home automation, thank you. I just need 3–4 quick questions to understand what you need, then I will arrange for our specialist to visit your home. Is now a good time?\" If not, book a callback (today evening or tomorrow morning), do not lose them.",
    tags: ['call', 'opening', 'first', 'script', 'intro', 'start', 'lead', 'phone', 'callback'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'proc-qualifying-questions',
    category: 'process',
    question: 'What questions should I ask to qualify a lead?',
    answer:
      "Four: (1) Property: new or existing, which area, how many bedrooms, builder name. (2) Stage: civil, interiors starting, or ready to move in; interiors starting now is hot. (3) Scope: switches and lighting, curtains, security, or full home. (4) Decision: who decides, family or interior designer, and a rough budget range. Three of four green means qualified: book the visit.",
    tags: ['qualify', 'qualification', 'questions', 'bant', 'lead', 'score', 'scoring', 'hot', 'warm', 'cold', 'qualified'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'proc-who-qualifies',
    category: 'process',
    question: 'What makes a lead worth a site visit?',
    answer:
      "Mumbai/MMR, 2BHK or bigger, premium or under renovation, interiors starting now (automation goes in during interiors), a scope bigger than one small item, and a decision-maker we can reach with a real budget, roughly ₹2L and above. Outside MMR but premium, or planning 6+ months out, goes to nurture. No property, no timeline or 'just pricing' gets a polite close.",
    tags: ['qualified', 'worth', 'visit', 'good lead', 'serious', 'budget', 'mmr', 'bhk', 'drop', 'nurture'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'proc-book-the-visit',
    category: 'process',
    question: 'How do I book the site visit?',
    answer:
      "Your job is not to give information, it is to book the visit. Offer two specific slots, never 'when are you free?', for example 'this Thursday or Saturday, morning or evening?'. Confirm the address and WhatsApp the confirmation before hanging up. Then log the lead in the CRM as Site Visit Booked with the date and the assigned closer.",
    tags: ['book', 'booking', 'site', 'visit', 'slot', 'schedule', 'meeting', 'appointment', 'close', 'confirm'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'proc-site-visit-cost',
    category: 'process',
    question: 'Does the site visit cost anything?',
    answer:
      "No. The specialist visit is free, and you leave with an exact quote.",
    tags: ['site', 'visit', 'free', 'charge', 'cost', 'fee', 'specialist'],
    source: QS,
    status: 'draft',
  },
  {
    id: 'proc-after-call-crm',
    category: 'process',
    question: 'What do I record in the CRM after a call?',
    answer:
      "Log the answers to the four qualifying questions, the scoring (qualified, nurture or drop), the products they asked for, and the builder name if any. Qualified leads become 'Site Visit Booked' with the date and the closer assigned. Nurture leads get a follow-up in 2 weeks.",
    tags: ['crm', 'record', 'log', 'after', 'call', 'notes', 'update', 'status', 'follow up', 'follow-up'],
    source: QS,
    status: 'draft',
  },
]
