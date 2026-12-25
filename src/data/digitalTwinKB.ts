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

export type DTCategory = 'pitch' | 'technical' | 'products' | 'objections' | 'process' | 'style'

/**
 * How solid the evidence for an entry is, so the team knows how far to trust it.
 *  his-words = quoted from Krish's own messages/voice notes
 *  observed  = read off his real client chats and calls (three homeowner deals)
 *  sop       = written down in his Lead-to-Close SOP
 *  mined     = pulled from his past messages, not yet confirmed by him
 *  script    = drafted from the sales scripts/marketing files, not from him speaking
 */
export type DTBasis = 'his-words' | 'observed' | 'sop' | 'mined' | 'script'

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
  basis?: DTBasis
}

export const DT_BASIS_LABEL: Record<DTBasis, string> = {
  'his-words': 'His own words',
  observed: 'Seen in his real client chats',
  sop: 'From his sales SOP',
  mined: 'Mined, not yet confirmed',
  script: 'From sales scripts',
}

export const DT_CATEGORY_LABEL: Record<DTCategory, string> = {
  pitch: 'Pitch',
  technical: 'Technical',
  products: 'Products',
  objections: 'Objections',
  process: 'Sales process',
  style: 'How Krish talks',
}

const QS = 'Qualification_Script_Vishakha.md'
const CAR = 'Meta_Carousel_HomeAutomation_Questions.md'
const BRIEF = 'GALAXY_CEO_PROMPT.md (sales-safe parts only)'
const PROF = 'KRISH_PROFILE_HOW_HE_TALKS_AND_SELLS (2026-12-11)'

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
      "Three things. One: a 5-year replacement warranty on installed homes, on our own brands, so we control the supply and we honour it. Two: 250+ homes already running, so this is proven, not a pilot. Three: our own manufacturing in Mumbai for lights, so we are confident enough to hand over samples. And we give one itemised quote for the whole home, with no surprise line items on install day. Do not claim we are cheaper than other brands: Krish does not lead with that, he leads with the spec.",
    tags: ['why', 'choose', 'better', 'different', 'competitor', 'usp', 'advantage', 'warranty', 'price', 'compare'],
    source: `${PROF}; ${CAR}`,
    status: 'draft',
    basis: 'observed',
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
    question: "It's too expensive. Your quote is higher than the other vendor.",
    answer:
      "Krish's order, every time: (1) Acknowledge and defend the spec first, e.g. 'Will re quote you. But sir please also see the technical specification, we are giving 16A switches and 5 years warranty'. (2) Offer a call, not a number: 'Can we connect on a call today, I will explain you line by line and we can see where to reduce'. (3) Cut scope before price: take items out (extra relays, scene panels) and say where he will not cut, e.g. 'it is optimised sir, 4 load and I have put 4 touch only, nothing is extra'. Then hand the choice back: 'You can choose what you want to change and I will send you the quote'. (4) A discount comes last and only from Krish himself. You never offer one. Do not run down the other vendor; show the spec difference. No number in the first reply.",
    tags: ['expensive', 'costly', 'price', 'cost', 'budget', 'cheap', 'cheaper', 'high', 'higher', 'afford', 'discount', 'objection', 'vendor', 'competitor', 'other', 'reduce', 'negotiate'],
    source: `${PROF}; ${QS}`,
    status: 'draft',
    basis: 'observed',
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

  // ── How Krish talks (from his real client chats and his own messages) ────
  {
    id: 'style-client-messages',
    category: 'style',
    question: 'How does Krish write to clients on WhatsApp?',
    answer:
      "Very short, in bursts. 'sir' or 'maam' in almost every message, never the client's first name. Greeting, then the ask, as separate messages ('Hi sir' / 'Good morning' / 'When can we connect?'). Lead with the answer or the number. Acknowledgements are one word: 'Okay', 'Noted', 'Done', 'Got it'. No 'Dear', no 'Greetings', no 'Hope you are doing well', no sign-off, almost no emoji. He splits one thought into two or three messages instead of one paragraph. A reply that is too polished does not sound like him. Festival wishes are short and on the day ('Happy holi').",
    tags: ['write', 'whatsapp', 'message', 'text', 'tone', 'voice', 'sound', 'draft', 'reply', 'sir', 'maam', 'short', 'style', 'talk', 'speak', 'communicate'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'style-language-mirror',
    category: 'style',
    question: 'Should I reply in English or Hindi?',
    answer:
      "Match the client. English to clients who write English; Roman-script Hinglish to clients who write Hinglish ('Ha sir subadar ko bola hai'). Hindi slips into an English chat only when the moment is informal. Never switch language on the other person. Business speech, not textbook.",
    tags: ['hindi', 'english', 'hinglish', 'language', 'reply', 'marathi', 'gujarati', 'match', 'mirror'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'style-explain-tech',
    category: 'style',
    question: 'How does Krish explain technology to a client?',
    answer:
      "A concrete picture, never a spec sheet, and the why in the client's own terms in the same line. Examples: BLDC fans have no regulator, so a dimmer button is wasted there. A 3-in-1 light's driver will not take a plain dim command, so he turns the button into a scene: one touch is yellow, next is 25%, next is 50%. A WiFi doorbell with the lock means you can talk to the person at the gate and open the lock even when you are out. Anything complicated moves to a call or Google Meet and he sets the link straight away: 'I can explain you what I have done and why and what I suggest'. Text is for logistics, calls are for explaining.",
    tags: ['explain', 'technical', 'technology', 'client', 'simple', 'jargon', 'bldc', 'fan', 'dimmer', 'doorbell', 'call', 'meet', 'gmeet', 'complicated', 'understand'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'style-dont-know',
    category: 'style',
    question: "What does Krish do when he doesn't know the answer?",
    answer:
      "He says so and never bluffs a warranty, a spec or a date. Real lines: 'Checking on that', 'I am not very technically sound in this, so the electrician would be better', 'Like I technically dont know how can this work'. He then hands it to the right person: CCTV, security, GST and bank-account questions go to Ketan Sir; lead times go to the supplier team. If it is not confirmed, say 'Checking sir' and do not promise.",
    tags: ['dont know', "don't", 'unsure', 'not sure', 'checking', 'bluff', 'promise', 'warranty', 'date', 'cctv', 'security', 'gst', 'ketan', 'escalate', 'hand'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'style-draft-rules',
    category: 'style',
    question: 'What are the rules when drafting a message as Krish?',
    answer:
      "Twelve rules in short: sir/maam in every message. Match the client's language. Short, two or three messages, leave small typos alone. Lead with the answer or number; no Dear, no sign-off. Anything needing explanation: offer a call and set a time. Recommend the better option with the reason in the same line. Never promise a warranty, spec or date that is not confirmed; say 'Checking sir'. Never a discount in a draft; cut scope instead, price is Krish's call. If the client's earlier ask is over 3 days old, lead with it and a date. GST, bank account and CCTV questions route to Ketan and say who is answering. Bots draft, a human sends. For developers, designers or lost deals, label the draft UNVALIDATED VOICE because there is no evidence yet of how he talks there.",
    tags: ['draft', 'rules', 'checklist', 'write', 'message', 'reply', 'whatsapp', 'unvalidated', 'developer', 'designer', 'lost', 'send'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },

  // ── Pitch (consultant style) ─────────────────────────────────────────────
  {
    id: 'pitch-consultant',
    category: 'pitch',
    question: 'How does Krish pitch: what makes him different from an order taker?',
    answer:
      "He sells as a consultant. He reads the architect's drawings and tells the client what is wrong, unprompted: 'I have marked 2 lines in this PDF, I feel the module used is wrong', 'we recommend please add COB/direct lights in this room as there are no direct lights', 'this light is not recommended in kitchen', 'I would recommend this to be concealed so we can hide the track'. He recommends the better option even when it was not asked, with the reason in the same line: 'this price is for wifi not zigbee, I would recommend zigbee as we are installing zigbee so it is better we take zigbee plates'.",
    tags: ['pitch', 'consultant', 'advice', 'recommend', 'drawing', 'architect', 'plan', 'pdf', 'wrong', 'better', 'sell', 'selling', 'approach', 'cob', 'lights', 'kitchen'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'pitch-trust-arguments',
    category: 'pitch',
    question: 'What trust arguments does Krish lead with?',
    answer:
      "Own manufacturing: 'I have a manufacturing hub in Mumbai for lights, so I came up with a very sturdy light', and he gives samples freely because 'it is own manufacturing, we are very confident'. A 5-year replacement warranty on installed homes. 250+ homes installed. And real spec over cheap spec: 'this is a 6A switch and we are providing 16A switches, sir these are not the same switch'.",
    tags: ['trust', 'proof', 'credibility', 'manufacturing', 'samples', 'sample', 'warranty', '250', 'homes', 'spec', '16a', '6a', 'switch', 'sturdy', 'confident'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'pitch-one-visit',
    category: 'pitch',
    question: 'Why does Krish want one visit to do everything at once?',
    answer:
      "Because the software part comes in at the same time: 'it is better that my person comes at one time and does everything at once, because then the software part also comes in.' Fewer visits for the client, and the system is configured while the hardware goes in.",
    tags: ['visit', 'once', 'one', 'everything', 'software', 'installation', 'install', 'person', 'team', 'schedule'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'pitch-elysia-vitrum-material',
    category: 'products',
    question: 'What are Elysia and Vitrum made of?',
    answer:
      "Elysia is aluminium tactile modular switches. Vitrum is glass touch. When selling Elysia, never put Vitrum down.",
    tags: ['elysia', 'vitrum', 'aluminium', 'aluminum', 'glass', 'touch', 'tactile', 'material', 'made', 'modular'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },

  // ── Technical ────────────────────────────────────────────────────────────
  {
    id: 'tech-alexa-workaround',
    category: 'technical',
    question: "A switch works in the app but Alexa won't discover it. What do I do?",
    answer:
      "Krish never answers a fixable problem with 'not supported yet'. His example: a switch worked in Smart Life but Alexa would not find it. He went into an IR/RF blaster, made a scene, added an 'AC' named after the switch, and linked the switch to it through the scene. The client says 'turn on cove light', Alexa turns on the 'AC', the scene fires and the real light comes on. Two limits: never use this trick on safety-critical loads, and tell the client honestly how it works if they ask.",
    tags: ['alexa', 'google', 'home', 'discover', 'smart life', 'integration', 'workaround', 'scene', 'blaster', 'ir', 'rf', 'not supported', 'voice', 'assistant', 'fix'],
    source: PROF,
    status: 'draft',
    basis: 'his-words',
  },
  {
    id: 'tech-new-device-order',
    category: 'technical',
    question: 'A client wants to control a device we have not seen. Where do I start?',
    answer:
      "Evidence first: ask for a photo of the device and a photo of its remote. Then pick the tool that matches the remote. For example, a 433 MHz RF remote means an IR+RF hub: learn each button, then test. Probe cheaply before assuming, and go around a blocked layer instead of waiting for a fix.",
    tags: ['new', 'device', 'unknown', 'remote', 'rf', '433', 'ir', 'hub', 'learn', 'button', 'control', 'support', 'troubleshoot', 'photo'],
    source: PROF,
    status: 'draft',
    basis: 'his-words',
  },
  {
    id: 'tech-retrofit-module',
    category: 'technical',
    question: 'Can we put a back module behind the existing switch instead of replacing it?',
    answer:
      "It is cheaper, but Krish does not recommend it: only one or two years of warranty, and the box gets 'very clumsy'. He prefers replacing with our own plates so the 5-year warranty applies.",
    tags: ['retrofit', 'back', 'module', 'existing', 'switch', 'behind', 'cheaper', 'box', 'clumsy', 'replace', 'old'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'tech-odd-configs',
    category: 'technical',
    question: 'The client wants an unusual plate, like a 7-touch or a 6-touch in aluminium.',
    answer:
      "Steer to a standard plate and state the price difference. 7-touch is 'very odd', so he moves it to 8-touch plus 2 socket. There is no 6-touch in aluminium, so he offers 8-touch and says what the price difference is. Never leave the client with an odd configuration.",
    tags: ['plate', '7', '6', 'touch', 'odd', 'unusual', 'standard', 'aluminium', '8-touch', 'socket', 'config', 'configuration', 'custom'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'tech-warranty-scope',
    category: 'technical',
    question: 'What does the 5-year warranty cover and not cover?',
    answer:
      "5-year replacement on installed homes, for manufacturing defects only. Not covered: surge or lightning, water, physical damage, and wrong wiring. Warranty starts on delivery to site. Third-party COB lights and strips are not confirmed to carry 5 years: Krish's own answer was 'Checking on that', and he says 'for 5 years of warranty we need to get a very good brand'. So do not promise 5 years on those.",
    tags: ['warranty', '5', 'year', 'cover', 'covered', 'exclude', 'surge', 'lightning', 'water', 'damage', 'wiring', 'replacement', 'cob', 'strip', 'third', 'party', 'defect'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },

  // ── Objections ───────────────────────────────────────────────────────────
  {
    id: 'obj-cut-the-quote',
    category: 'objections',
    question: 'The client asks me to reduce the quote or cut the budget.',
    answer:
      "Justify each line when asked to cut, panel by panel, by load count, and say where he will not cut: 'there is no switch near it so I do not recommend changing it'; 'the max I can do to reduce is 2 qty of 4 touch but you will not have any scene there'. Cut scope before price (32A relays, scene panels, one video door phone instead of nine). Offer help: 'I am working out from where I cut, if you want I will help you with that'. Then hand the choice back: 'You can choose what you want to change from this and I will make that and send you the quote'. Holding price: 'I already gave the best rate but I will check once' is Krish's line, not yours.",
    tags: ['reduce', 'cut', 'budget', 'less', 'remove', 'lower', 'trim', 'scope', 'quote', 'revise', 'requote', 're-quote', 'negotiate', 'discount', 'panel'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'obj-ask-for-discount',
    category: 'objections',
    question: 'The client is asking for a discount.',
    answer:
      "You never offer or promise a discount. A discount is Krish's alone, comes last, and he frames it as personal and final ('for you it would be 16000 maam', 'this is the best that I can do sir'). Your move: hold the spec, offer to cut scope on a call, and tell the client you will check with Krish. No number in the first reply.",
    tags: ['discount', 'offer', 'less', 'best', 'price', 'negotiate', 'bargain', 'final', 'rate', 'off', 'percent'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },

  // ── Sales process ────────────────────────────────────────────────────────
  {
    id: 'proc-lead-quiet',
    category: 'process',
    question: 'A lead has gone quiet after the quote. What do I do?',
    answer:
      "Krish's real pattern with one client: about one short ping a day for four weeks ('Hi sir good morning', 'When can we connect?', 'Any updates?'). He never added pressure, never cut the price to restart the thread, never sent a long message. When the client surfaced he gave a reason to meet (a demo) and the deal closed about a month later. Rule: short daily 'Hi sir' plus 'any updates?', not a price cut. When they reply, turn it into a meeting.",
    tags: ['quiet', 'silent', 'ghost', 'no reply', 'follow', 'follow-up', 'followup', 'cold', 'chase', 'lead', 'pending', 'updates', 'response', 'responding'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'proc-overdue-client-ask',
    category: 'process',
    question: "A client asked for something days ago and we haven't answered. How do I reply?",
    answer:
      "If a client's ask is older than 3 days with no answer, the reply leads with that ask and a date, names who owns it, and says when the client will next hear ('Friday, with or without the answer'). Do not give a time you cannot keep: missed 'in 30 mins' promises are what make clients doubt after they have paid. Apologise specifically ('Sorry sir for the delay'), then follow through.",
    tags: ['overdue', 'delay', 'late', 'pending', 'waiting', 'asked', 'days', 'reply', 'sorry', 'apologise', 'apology', 'complaint', 'angry', 'upset', 'communication'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'proc-ask-advance',
    category: 'process',
    question: 'How do I ask the client for the advance?',
    answer:
      "Ask plainly and tie it to speed: 'Will need some payment to order sir', 'to expedite will need payment sir so we can work faster', 'sir reminder for payment 1 lakh would be needed'. Confirm receipt in one line. Do NOT quote an advance percentage as policy: the printed quote and the SOP say different things, and the amount for a new client is Ketan's decision, so check before stating one.",
    tags: ['advance', 'payment', 'pay', 'money', 'collect', 'percent', 'order', 'booking', 'deposit', 'reminder', 'receipt', 'cash'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'proc-quote-terms',
    category: 'process',
    question: 'What are the standard terms on a Galaxy quotation?',
    answer:
      "Validity 30 days. GST extra at 18%. Delivery 10 to 15 days after PO plus advance. Freight extra outside Mumbai. Warranty starts on delivery to site. Client is responsible for the material once delivered. Five scenes per room free; changes are charged. Wiring and civil/carpentry are not in scope. A changed quote is re-issued as a new PDF with the change in the file name, not edited in chat. (Advance terms: ask Krish or Ketan, see the advance entry.)",
    tags: ['terms', 'conditions', 'validity', 'gst', 'delivery', 'freight', 'scenes', 'wiring', 'civil', 'scope', 'quotation', 'quote', 'pdf', 'warranty', 'starts'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'proc-onboarding',
    category: 'process',
    question: 'What do I do after the client pays the advance?',
    answer:
      "Same onboarding, word for word: send the Google Form link, then 'Galaxy Site SOP Oct 2025' PDF, then 'Fill this form', then 'sign this paper and send hard copy'. If it does not come back: 'Not yet received SOP'. During the job send photos with 'Work in progress sir', keep the client in the loop, and before spending on site ask 'Should I wait for approval or go ahead?'.",
    tags: ['onboarding', 'after', 'advance', 'paid', 'form', 'sop', 'google', 'sign', 'site', 'progress', 'photos', 'start', 'project', 'kickoff'],
    source: PROF,
    status: 'draft',
    basis: 'observed',
  },
  {
    id: 'proc-new-joinee-first-call',
    category: 'process',
    question: 'I am new. What should I focus on in my first calls with leads?',
    answer:
      "Krish's coaching to a new joinee: 'Don't go for pricing right now, just understanding, then go for lights.' Understand the home first, qualify with the four questions, book the site visit. (Mined from his past messages, not yet confirmed by him.)",
    tags: ['new', 'joinee', 'beginner', 'first', 'calls', 'start', 'learn', 'pricing', 'understanding', 'lights', 'coaching', 'advice'],
    source: PROF,
    status: 'draft',
    basis: 'mined',
  },

]
