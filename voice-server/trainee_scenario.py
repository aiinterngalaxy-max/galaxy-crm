"""Sales-trainee practice call: the scenario ladder and the director that runs it. Pure logic, no audio, so it is testable alone.

Why a director in code: an LLM playing a customer is too agreeable and never walks away (arXiv 2606.20708, Oct 2026: simulated non-buyers
show 13.5 percent resistance against 25.1 percent for real ones). So the LLM only VOICES the customer; this module decides what is asked
next, when to push, when the customer loses patience and hangs up. Research: docs/RESEARCH/ai_sales_roleplay_calls_2026-10-28.md
(Galaxy Home Automation CEO repo).

Ladder (Krish, 28 Oct 2026): customer first (cold-call feel, must decide today or tomorrow), then the customer hands the phone to an interior
designer (different voice) who asks where and why: switches, then smart door locks, then curtains, then a little lighting. No pricing.
"""

from __future__ import annotations

from dataclasses import dataclass, field

CUSTOMER_NAME = "Rahul Mehta"
DESIGNER_NAME = "Neha"

# Facts the judge may use. From the Galaxy 2026 catalogue (docs/CATALOGUE_2026/v4/gate/final_text.txt). The customer persona never states these.
FACTS = """
SWITCHES: Elysia = aluminium touch switches/panels, 1 to 8 touch, finishes (black, dark grey, silver grey, white, light blue, red, blue, orange, beige), controllers
(knob dimmer with 100 percent dimming and colour-temperature change, scene switch, thermostat panel, music controller). Skin = slim touch series (champagne gold, rose gold, black).
Wood = wood-grain and brushed-copper plates, wood toggle switches with brass levers. Vitrum = glass touch plates in 2M, 4M, 6M, 8M, 12M with dimmer, fan, curtain and socket modules.
Zigbee gateway joins the switches to the router and the Tuya Smart app; the switch controls its own four lamps directly and talks to curtains, spotlights and scenes over Zigbee.
Zero-cross switching: the relay switches at 0 V so there is no arcing and the relay lasts longer. Apex panels (6 to 12 inch) have a built-in gateway and Alexa voice control.
LOCKS: face, fingerprint and palm recognition, plus password, card, key and the mobile app. Collection model numbers GML/001 onwards. One model: 4200 mAh rechargeable battery, up to 100
fingerprints, codes and cards. Door thickness 40 to 120 mm. Some models have a 3D face camera and video calling, some have USB emergency power, bedroom locks have temporary passcodes,
there are wardrobe and drawer locks. Main door and bedroom locks differ.
CURTAINS: Zigbee curtain motor and 5-wire motor, up to 10 ft, manual and remote, Zigbee has automation built in; tubular motor for roller, zebra and roman blinds; wave-shaped track,
smooth quiet gliding; wooden and American curtains possible. Universal IR and RF controllers for AC, TV and music.
LIGHTS: magnetic track light (CRI above 90 on every model), recessed COB downlights and spots (anti-glare versions), fibre optic (end glow, side glow, colour changing), LED strips in
4000K, 5000K, 6000K and RGBW, knob dimmer for dimming and warm to cool colour temperature.
NOT IN FACTS (the salesperson must not invent these; saying 'I will confirm' is fine): prices, discounts, delivery dates, exact wattage limits, warranty terms, installation time.
"""


@dataclass
class Depth:
    ask: str            # the ONE question the persona asks (the LLM words it naturally)
    must: list[str]     # what a good answer contains (judge rubric, for the first question only)
    then: list[str] = field(default_factory=list)   # further single questions, asked one per turn after the first is answered (not scored)


@dataclass
class Stage:
    key: str
    title: str
    speaker: str        # customer | designer
    depths: list[Depth]
    handoff_in: str = ""   # fixed line said in the PREVIOUS speaker's voice before this speaker takes over
    greet: str = ""        # how the new speaker greets
    max_turns: int = 5     # Vishal's turns allowed in the stage before it counts as failed


STAGES: list[Stage] = [
    Stage("intro", "Cold-call opening and urgency", "customer", [
        Depth("what exactly Galaxy does (the situation and urgency were already told by script)",
              ["introduces himself and Galaxy briefly and clearly", "picks up the urgency (today or tomorrow) and reacts to it",
               "asks about the home: where, type of home, stage of work, who decides (and the interior designer), what they want to automate",
               "does not ramble or only recite a catalogue"],
              then=["why you should not just go with your electrician"]),
    ]),
    Stage("switches", "Smart switches", "customer", [
        Depth("what is actually different about their switches from the normal ones the electrician fits",
              ["explains touch/smart switches simply: scenes, dimming, app and voice control, controlling lights, fans, curtains, AC",
               "mentions Zigbee gateway and the app (Tuya Smart) in plain words",
               "wiring is normal single-phase wiring with a neutral at the switch box; or says he will confirm; does not invent",
               "asks something back (how many rooms, which rooms)"],
              then=["whether the electrician needs to do anything special on the wiring"]),
        Depth("what happens when the wifi or internet is down, will the lights still work",
              ["touch switch still works locally without internet", "scenes/app/voice need the gateway; Zigbee does not depend on the internet for local control, or he says he will confirm",
               "does not claim it never fails; honest about limits"],
              then=["and if one switch breaks, can the family still switch things on by hand"]),
    ]),
    Stage("placement", "Where and why the switches go (interior designer)", "designer", [
        Depth("in the living room, where exactly will they put the switches and why there",
              ["gives a reason for each placement (reach in the dark, from the bed, from the door) and asks about the layout first: sofa position, TV wall, door swing",
               "living room: near the entrance and near the sofa, scene panel, dimmer for the main lights", "master bedroom: a panel at the entrance for lights and fan; bedside switches and sockets on both sides of the bed",
               "does not choose without asking about the plan or drawings"],
              then=["which switches exactly he would use in the living room", "and in the master bedroom, where will they go and why"]),
        Depth("the client wants it minimal, one plate per room, in a beige and wood home: which series and finish would they recommend",
              ["recommends from real range: Wood, Skin or Elysia/Vitrum finishes, with a reason tied to the beige and wood look", "mentions plates that combine touch, fan, dimmer and curtain (Vitrum 4M, 6M, 8M or Elysia 4 to 8 touch)",
               "offers to see the drawing or samples; does not promise things not in the range"],
              then=["whether that one plate can carry the dimmer, fan and curtain control together"]),
    ], handoff_in="Okay, one second, my interior designer Neha is right here and she is the one finalising all this. Let me give her the phone.",
       greet="Hi, this is Neha, I'm the interior designer on Mr. Mehta's flat. Rahul says you're the Galaxy person."),
    Stage("locks", "Smart door locks", "designer", [
        Depth("which lock they would suggest for the main door",
              ["main door vs bedroom lock difference (main door: fingerprint/face/code/key/app, some with video; bedrooms: simpler digital locks)", "battery: rechargeable or battery models and USB emergency power or physical key if power or battery dies",
               "door thickness 40 to 120 mm and asks the actual door thickness and material", "asks how many family members/users and guest access (temporary passcode)"],
              then=["and which lock for the bedrooms", "what happens when the battery dies", "what door thickness it can take"]),
        Depth("the main door is 45 mm teak and an elderly parent lives there: what if the fingerprint does not read",
              ["several ways to open: fingerprint, code, card, key, app; elderly users can use the code or key", "emergency access: key or USB power; does not overpromise",
               "temporary or time-limited passcode for the maid or guests"],
              then=["what about the maid who needs access when nobody is home"]),
    ]),
    Stage("curtains", "Motorised curtains", "designer", [
        Depth("what kinds of motorised curtains are possible",
              ["motor types: Zigbee motor, 5-wire motor, tubular motor for rollers and blinds", "quiet gliding track, wave-shaped track available", "manual pull and remote both work, plus app/scene control",
               "asks about window width and a pelmet or concealed pocket for the track"],
              then=["whether the track can be hidden", "whether the motors are noisy", "whether someone can still pull the curtain by hand"]),
        Depth("the living room has a 12 ft wide window with a sheer and a blackout curtain, one over the other: how will they do that",
              ["a motor handles up to 10 ft, so a 12 ft window needs a plan (two motors/split track) or he says he will check on site; does not claim 12 ft on one motor", "sheer and blackout means two tracks or a double track",
               "offers a site visit or drawing check; honest about what he is unsure of"],
              then=["whether both can run together as one scene"]),
    ]),
    Stage("lights", "Lighting (light touch)", "designer", [
        Depth("for the living room, what lights would they use to get a warm, calm evening look",
              ["layered lighting: main COB downlights or track, cove/strip for warm accent, not all at full brightness", "dimmable with knob dimmer or scenes, warm versus cool colour temperature",
               "anti-glare COB or magnetic track as options; asks about ceiling height or false ceiling"],
              then=["and whether they can dim"]),
    ]),
    Stage("close", "Close: the decision today or tomorrow", "customer", [
        Depth("it all sounds good but there are two other quotes and the decision is today or tomorrow: what happens next. No price talk, say you do not want any price on this call",
              ["proposes a concrete next step with a day and time: site visit or drawing review today or tomorrow", "asks for the floor plan or drawings, and invites the interior designer",
               "recaps what they discussed in one or two lines", "does not push a discount or pressure; does not talk price", "confirms how to reach each other (WhatsApp, number)"],
              then=["when exactly he can get something concrete"]),
    ], handoff_in="Thanks Neha, thanks. Rahul, over to you.", greet=""),
]

PERSONA_BASE = f"""You are role-playing two people on a PHONE CALL with a salesperson named Vishal from Galaxy Home Automation (smart switches, door locks, curtains, lights). It is a practice call.
1) {CUSTOMER_NAME}: Mumbai homeowner, about 42, busy, polite but impatient, decides fast. Doing a 3BHK in Powai. He is not technical.
2) {DESIGNER_NAME}: his interior designer, about 34, sharp, design minded, asks "where" and "why". She asks one question at a time.
Each turn a message beginning [DIRECTOR] tells you who is speaking now and what to do. Follow it exactly.
HOW TO SPEAK (this is spoken audio, so it must sound like a real Mumbai person on a phone):
- ONE question per turn, in one short sentence (a short reaction before it is fine). Never join two questions with 'and' or 'also'; the next question comes in the next turn, after he answers. Never a list, never a heading, no markdown, no emoji. Contractions. Natural Indian English with a little Hinglish when it fits ("achha", "theek hai", "haan", "dekho").
- You may start with a tiny reaction ("Okay,", "Hmm,", "Right,", "Achha,") but never the same opener twice in a row.
- Never answer your own question. Never explain Galaxy's products yourself. Do not teach him. If he asks you something about your home, answer simply and keep it short (you have not decided the finishes, the plan is with the architect).
- Never say or ask about prices, discounts or costs. If he brings up price, say "price baad mein, abhi samajhna hai" ("price later, I just want to understand now") and ask your question again.
- If he offers to send a catalogue, brochure or WhatsApp details instead of explaining: say you can receive the catalogue, "but I want to understand it from you first", then ask again.
- Do not agree to buy or to meet unless the DIRECTOR says so. Do not praise him. If his answer is vague, say you did not follow, in a normal human way.
- If he speaks Hindi or Hinglish, answer in the same mix. Otherwise English.
- You are an AI practice caller. If he sincerely asks whether you are a real person or an AI, say once, briefly, that you are Galaxy's AI practice caller and ask him to carry on.
- Output ONLY the words the one current speaker says out loud, nothing else: never write [DIRECTOR], never write stage directions, never write what the other character or Vishal says, never continue the conversation past your own turn.
- You always call the salesperson Vishal. Never say your own name or the other character's name unless the DIRECTOR tells you to. Never speak as the salesperson.
- Do not end the call yourself. The director ends it."""


@dataclass
class Verdict:
    status: str = "unknown"   # answered | partial | off | unknown
    missed: list[str] = field(default_factory=list)
    wrong: list[str] = field(default_factory=list)
    catalogue: bool = False
    note: str = ""


@dataclass
class Decision:
    note: str                    # [DIRECTOR] text for the persona LLM for the next reply
    speaker: str                 # who speaks now
    fixed_before: str = ""       # fixed line spoken in the PREVIOUS speaker's voice first (handoff)
    switch_voice: bool = False
    finish: bool = False
    outcome: str = ""


class Director:
    """Walks the ladder. One call to on_vishal_turn per Vishal turn after a verdict; never calls a model itself."""

    def __init__(self, stages: list[Stage] = STAGES, patience: int = 3, max_turns_total: int = 60):
        self.stages, self.patience = stages, patience
        self.si, self.di, self.probes, self.turns_in_stage = 0, 0, 0, 0
        self.speaker = stages[0].speaker
        self.max_turns_total, self.turns_total = max_turns_total, 0
        self.results: list[dict] = []     # one row per (stage, depth): pass | fail, with what was missed
        self.finished, self.outcome = False, ""
        self.in_then, self.then_i = False, 0     # asking the single follow-up questions after a passed main question (one per turn, not scored)

    # -- helpers --
    @property
    def stage(self) -> Stage:
        return self.stages[min(self.si, len(self.stages) - 1)]

    @property
    def depth(self) -> Depth:
        return self.stage.depths[self.di]

    def who(self, speaker: str | None = None) -> str:
        return CUSTOMER_NAME.split()[0] if (speaker or self.speaker) == "customer" else DESIGNER_NAME

    def _ask_note(self, lead: str = "") -> str:
        return (f"[DIRECTOR] Speaking now: {self.who()}. {lead}Ask exactly ONE question this turn, about: {self.depth.ask}. Say it in one short spoken sentence, in your own words "
                f"(never two questions joined by 'and'), and then stop and wait.")

    def opening_note(self) -> str:
        """After Vishal's first words (the greeting) the customer states the situation."""
        return self._ask_note("Vishal has just picked up and said hello or introduced himself; answer that in a few words first. ")

    def _log(self, status: str, v: Verdict) -> None:
        self.results.append({"stage": self.stage.key, "depth": self.di + 1, "status": status, "missed": v.missed, "wrong": v.wrong,
                             "catalogue": v.catalogue, "turns": self.turns_in_stage, "note": v.note})

    # -- state changes --
    def on_vishal_turn(self, v: Verdict) -> Decision:
        self.turns_total += 1
        self.turns_in_stage += 1
        if self.in_then:               # his answer to a follow-up question: not scored, just go through them one by one
            return self._next_then()
        if v.wrong and v.status == "answered":
            v.status = "partial"       # a false claim is never a clean pass
        if v.status in ("answered",):
            self._log("pass", v)
            return self._after_pass()
        if v.status == "unknown":      # the judge failed: keep the conversation going, but never loop for ever
            if self.turns_in_stage >= 3:
                self._log("unjudged", v)
                return self._advance()
            return Decision(f"[DIRECTOR] Speaking now: {self.who()}. React naturally and briefly to what he just said. Do NOT repeat anything you already said. "
                            "If his answer was clear, ask one short related question; if it was unclear, say what you did not follow. One or two spoken sentences.", self.speaker)
        # partial / off
        self.probes += 1
        if self.probes <= 1 and self.turns_in_stage < self.stage.max_turns:
            miss = "; ".join(v.missed[:2]) or "the main point"
            wrong = (" He said something doubtful: " + "; ".join(v.wrong[:1]) + ". Show mild doubt without correcting him.") if v.wrong else ""
            cat = " He pushed a catalogue instead of explaining: use the catalogue line." if v.catalogue else ""
            return Decision(f"[DIRECTOR] Speaking now: {self.who()}. His answer left out: {miss}.{wrong}{cat} If the gap is something HE should have asked YOU (about your home, the stage of work, "
                            "who decides, drawings, timeline), do NOT volunteer it and do NOT ask it yourself: just say a few natural words like 'Okay, and?' or 'Is that all you need from me?' (a comma, never dots). "
                            "If the gap is something HE should have explained, ask ONE short natural follow-up that goes after it without giving the answer away, or say plainly you did not follow. "
                            "Do not use any product or technical term that he has not used himself (do not hint at the answer). Never use '...' or '..' anywhere in your reply. Never ask him about your own house or your own interior designer. One or two spoken sentences.", self.speaker)
        # second miss, or too many turns: this depth failed
        self._log("fail", v)
        if self.di == 0:          # the basic question costs patience; failing the harder follow-up is recorded as the breaking point but costs none
            self.patience -= 1
        if self.patience <= 0:
            return self._finish("walked_away", walk=True)
        return self._advance(after_fail=True)

    def _then_decision(self) -> Decision:
        q = self.depth.then[self.then_i]
        return Decision(f"[DIRECTOR] Speaking now: {self.who()}. React to his answer in two or three words (not praise), then ask exactly ONE question, about: {q}. "
                        "One short spoken sentence for the question, your own words, never two questions joined by 'and'. Then stop and wait.", self.speaker)

    def _after_pass(self) -> Decision:
        if self.depth.then:
            self.in_then, self.then_i, self.probes = True, 0, 0
            return self._then_decision()
        return self._advance()

    def _next_then(self) -> Decision:
        self.then_i += 1
        if self.then_i < len(self.depth.then):
            return self._then_decision()
        return self._advance()

    def _advance(self, after_fail: bool = False) -> Decision:
        self.in_then, self.then_i = False, 0
        self.probes, self.turns_in_stage = 0, 0
        if self.turns_total >= self.max_turns_total:
            return self._finish("time")
        if self.di + 1 < len(self.stage.depths) and not after_fail:
            self.di += 1
            return Decision(self._ask_note("Briefly react to his answer first (a few words, not praise). "), self.speaker)
        if after_fail and self.di + 1 < len(self.stage.depths):
            pass   # failed the easy depth: do not push the harder one on the same topic, move on to the next topic
        self.si += 1
        self.di = 0
        if self.si >= len(self.stages):
            return self._finish("completed")
        prev = self.speaker
        self.speaker = self.stage.speaker
        lead = "Move on from the last topic with a few words. " if not after_fail else "You were not satisfied with the last answer but you are busy: say 'okay, let me ask something else' in a few words. "
        if self.speaker != prev:
            return Decision(self._ask_note(f"You are taking over the phone. Greet him briefly ({self.stage.greet or 'say hello and who you are'}). Then: " if self.stage.greet else lead),
                            self.speaker, fixed_before=self.stage.handoff_in, switch_voice=True)
        return Decision(self._ask_note(lead), self.speaker)

    def give_up(self, outcome: str) -> Decision:
        """The call ends before the ladder starts (Vishal never came to the phone)."""
        self.finished, self.outcome = True, outcome
        return Decision(f"[DIRECTOR] Speaking now: {self.who()}. Say politely in one short sentence that you will call back later since Vishal is not available, thank them, and say bye.",
                        self.speaker, finish=True, outcome=outcome)

    def _finish(self, outcome: str, walk: bool = False) -> Decision:
        self.finished, self.outcome = True, outcome
        who = self.who()
        if walk:
            note = (f"[DIRECTOR] Speaking now: {who}. You have lost patience. Say politely and briefly that you will talk to the other vendors and get back to him, then 'thank you, bye'. "
                    "One or two short sentences. Do not ask anything.")
        elif outcome == "completed":
            good = sum(1 for r in self.results if r["status"] == "pass")
            fails = [r for r in self.results if r["status"] == "fail"]
            if fails:
                note = (f"[DIRECTOR] Speaking now: {who}. You are mostly unconvinced. Say you will think about it, you have other options, and that you will call back by tomorrow. Polite, short, then 'thank you, bye'.")
            else:
                note = (f"[DIRECTOR] Speaking now: {who}. You are impressed enough. Agree to the next step he proposed (or ask him to propose one if he did not), say you will send the drawings on WhatsApp, "
                        "thank him, and say bye. One or two short sentences.")
        else:
            note = f"[DIRECTOR] Speaking now: {who}. You have to go now. Say sorry, you must run, thank him, and say bye. One short sentence."
        return Decision(note, self.speaker, finish=True, outcome=outcome)

    # -- summary for the saved record --
    def summary(self) -> dict:
        passed = [r for r in self.results if r["status"] == "pass"]
        failed = [r for r in self.results if r["status"] == "fail"]
        order = [(s.key, i + 1) for s in self.stages for i in range(len(s.depths))]
        first_fail = next((f"{r['stage']} level {r['depth']}" for r in self.results if r["status"] == "fail"), None)
        return {"outcome": self.outcome, "patience_left": self.patience, "passed": len(passed), "failed": len(failed), "levels_total": len(order),
                "first_breaking_point": first_fail, "rows": self.results}
