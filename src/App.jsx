import React, { useState, useRef, useEffect } from "react";

// ---- NCOT Intake & Triage Assistant ----
// Conversational intake -> structured screening record -> triage tier + pathway

const FIELDS = [
  { key: "patient_name", q: "Let's start with the basics. What is the child or adult's name?", section: "Patient Information" },
  { key: "age", q: "What is their age?", section: "Patient Information" },
  { key: "gender", q: "What is their gender?", section: "Patient Information" },
  { key: "guardian_name", q: "Who is the guardian or caregiver filling this out, and what is your relationship to the patient?", section: "Patient Information" },
  { key: "mobile", q: "What is the best mobile number to reach you on?", section: "Patient Information" },
  { key: "referral_source", q: "How did you hear about NCOT? (self, community, private clinic, another NGO, or something else)", section: "Referral & History" },
  { key: "main_concern", q: "In your own words, what is the main concern that brings you here today?", section: "Referral & History" },
  { key: "previous_diagnosis", q: "Has the patient received any previous diagnosis from a doctor? If so, what was it? If none, just say no.", section: "Referral & History" },
  { key: "past_treatments", q: "Have they had any past treatments, therapies, or medications for this? Please describe, or say none.", section: "Referral & History" },
  { key: "milestones", q: "Thinking back to early childhood \u2014 were developmental milestones (sitting, walking, talking) delayed, normal, or are you unsure?", section: "Developmental & Medical" },
  { key: "speech", q: "How would you describe their speech and language ability \u2014 delayed or normal for their age?", section: "Developmental & Medical" },
  { key: "motor", q: "And their motor skills (movement, coordination) \u2014 delayed or normal?", section: "Developmental & Medical" },
  { key: "behavior", q: "Are there any behavior issues you're concerned about \u2014 for example aggression, self-injury, severe tantrums, or wandering/elopement? Please describe, or say no.", section: "Developmental & Medical" },
  { key: "seizures", q: "Does the patient have seizures or epilepsy? If yes, are they currently active/uncontrolled?", section: "Developmental & Medical" },
  { key: "medication", q: "Are they currently taking any medication? Please list, or say none.", section: "Developmental & Medical" },
  { key: "daily_living", q: "For daily living \u2014 eating, dressing, hygiene \u2014 are they independent or do they need assistance?", section: "Function & Social" },
  { key: "school_work", q: "Are they currently attending school or working?", section: "Function & Social" },
  { key: "social", q: "How would you describe their social interaction \u2014 good, limited, or withdrawn?", section: "Function & Social" },
  { key: "caregiver_stress", q: "Lastly, and honestly \u2014 how would you describe your own stress level as the caregiver right now? Low, moderate, or high?", section: "Function & Social" },
];

const SAFETY_KEYWORDS = [
  // English
  "self-harm", "self harm", "suicide", "hurt himself", "hurt herself",
  "hurt others", "harm others", "aggressive", "aggression", "hit", "bite",
  "biting", "elope", "wander", "run away", "ran away", "dangerous",
  "head bang", "headbang", "self injur",
  // Roman Urdu (common phrasings; not exhaustive)
  "khud ko nuksan", "khud ko maarta", "khud ko marta", "khud ko zakhmi",
  "maarta hai", "marta hai", "maar peet", "ladta hai", "gussa karta",
  "ghar se nikal jata", "bhaag jata", "bhag jata",
  "kaata hai", "kaatta hai", "sar maarta",
];

// Negation markers checked in a small word-window before a matched keyword,
// so "no aggression" / "nahi maarta" / "kabhi nahi" don't false-positive.
const NEGATION_MARKERS = [
  "no", "not", "never", "none", "without", "isn't", "doesn't", "didn't", "won't",
  "nahi", "nai", "kabhi nahi", "bilkul nahi",
];

function hasNegationBefore(lower, matchIndex, windowChars = 25) {
  const start = Math.max(0, matchIndex - windowChars);
  const window = lower.slice(start, matchIndex);
  return NEGATION_MARKERS.some((neg) => window.includes(neg));
}

// NOTE on deployment: this fetch() call to api.anthropic.com works inside the
// Claude.ai artifact sandbox (where the request is proxied and authenticated
// automatically) but will FAIL with a CORS error in any other deployment
// (e.g. hosted on its own domain for NCOT staff/caregivers to use directly),
// because no API key is attached and the browser blocks the cross-origin
// request. The catch block below provides a static fallback closing message
// so the app still functions correctly either way — but if/when this is
// deployed outside Claude.ai, the "AI-generated closing message" feature
// will silently never fire. That's expected, not a bug, given the no-backend
// constraint discussed — flagging it here so it isn't mistaken for working
// in production when it was only ever tested inside the sandbox.
// --- NCOT backend (Google Apps Script web app) ---
// Paste your deployed Apps Script URL (ends in /exec) and the shared secret
// you set in that script. See ncot-apps-script.gs setup comments.
const NCOT_BACKEND_URL = "https://script.google.com/macros/s/AKfycbwq0WZdmw5ggBaCoYvK4J2Gi7Zs7ek3dTdNscdGIx-xSReEdEtig6VrMJIyU56FtfHEjA/exec";
const NCOT_SHARED_SECRET = "123ncot"; // must match the script

function submitToBackend(record, triage) {
  return fetch(NCOT_BACKEND_URL, {
    method: "POST",
    // Apps Script web apps don't support custom headers well from a plain
    // fetch without triggering a CORS preflight it can't answer; text/plain
    // avoids the preflight while Apps Script still parses the JSON body fine.
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ secret: NCOT_SHARED_SECRET, record, triage }),
  })
    .then((r) => r.json())
    .then((data) => {
      if (!data.ok) throw new Error(data.error || "backend rejected submission");
      return true;
    });
}

function callClaude(messages, system) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  return fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: controller.signal,
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      system,
      messages,
    }),
  })
    .then((r) => r.json())
    .then((data) => {
      clearTimeout(timeout);
      const text = (data?.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      return text;
    });
}

// Returns { risk: bool, matched: string|null } instead of a plain boolean,
// and checks for a negation marker just before the matched keyword.
function detectSafetyRisk(text) {
  if (!text) return { risk: false, matched: null };
  const lower = text.toLowerCase();
  for (const kw of SAFETY_KEYWORDS) {
    const idx = lower.indexOf(kw);
    if (idx !== -1 && !hasNegationBefore(lower, idx)) {
      return { risk: true, matched: kw };
    }
  }
  return { risk: false, matched: null };
}

function computeTriage(record) {
  const flags = [];
  let urgent = false;

  // Seizure logic: distinguishes CONFIRMED-ACTIVE seizures from AMBIGUOUS
  // "yes" answers with no recency/control info. Both still route to urgent
  // (false-negative risk outweighs false-positive risk here), but the flag
  // text differs so staff know whether to treat it as a confirmed emergency
  // or as "needs a quick verification call."
  const seizureText = (record.seizures || "").toLowerCase();
  const seizureSaysYes = seizureText.includes("yes") || seizureText.includes("epilep");
  const seizureSaysControlled =
    seizureText.includes("controlled") ||
    seizureText.includes("no longer") ||
    seizureText.includes("not active") ||
    seizureText.includes("years ago") ||
    seizureText.includes("year ago") ||
    seizureText.includes("stopped") ||
    seizureText.includes("khatam") || // Roman Urdu: "finished/ended"
    seizureText.includes("control mein");
  const seizureSaysActive =
    seizureText.includes("active") ||
    seizureText.includes("uncontrolled") ||
    seizureText.includes("frequent") ||
    seizureText.includes("today") ||
    seizureText.includes("this week") ||
    seizureText.includes("abhi") || // Roman Urdu: "right now"
    seizureText.includes("aaj"); // Roman Urdu: "today"

  if (seizureSaysYes && (seizureSaysActive || !seizureSaysControlled)) {
    // Ambiguous "yes" with no recency/control info still routes to urgent
    // for staff review, but is labeled distinctly from confirmed-active so
    // staff know to verify rather than treat it as confirmed emergency.
    urgent = true;
    flags.push(
      seizureSaysActive
        ? "Active/uncontrolled seizures reported"
        : "Seizure history reported, current status unclear — verify with caregiver"
    );
  }

  const behaviorCheck = detectSafetyRisk(record.behavior);
  if (behaviorCheck.risk) {
    flags.push(`Safety-risk behavior reported (matched: "${behaviorCheck.matched}")`);
    const stress = (record.caregiver_stress || "").toLowerCase();
    if (stress.includes("high")) {
      urgent = true;
      flags.push("High caregiver stress combined with safety-risk behavior");
    }
  }

  const concernCheck = detectSafetyRisk(record.main_concern);
  if (concernCheck.risk) {
    urgent = true;
    flags.push(`Safety concern mentioned in main concern (matched: "${concernCheck.matched}")`);
  }

  // Pathway logic - age based, per Hamid's direction
  const ageNum = parseInt((record.age || "").replace(/[^0-9]/g, ""), 10);
  let pathway = "Adolescent & Adult Support";
  const seizurePrimary =
    seizureText.includes("yes") &&
    (record.main_concern || "").toLowerCase().includes("seizure");

  if (seizurePrimary) {
    pathway = "Neuro-Psychiatric Support";
  } else if (!isNaN(ageNum) && ageNum < 12) {
    pathway = "Early Childhood Program";
  } else if (!isNaN(ageNum) && ageNum >= 12) {
    pathway = "Adolescent & Adult Support";
  }

  const addOns = [];
  const stress = (record.caregiver_stress || "").toLowerCase();
  if (stress.includes("moderate") || stress.includes("high")) {
    addOns.push("Caregiver Counseling");
  }

  return {
    tier: urgent ? "URGENT" : "Routine",
    flags,
    pathway,
    addOns,
  };
}

export default function App() {
  const [stage, setStage] = useState("intro"); // intro -> chat -> summary
  const [stepIndex, setStepIndex] = useState(0);
  const [record, setRecord] = useState({});
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [triage, setTriage] = useState(null);
  const [liveFlag, setLiveFlag] = useState(null); // live banner shown mid-screening on first risk signal
  const [submitStatus, setSubmitStatus] = useState("idle"); // idle | sending | sent | failed
  const scrollRef = useRef(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, loading]);

  const startIntake = () => {
    setStage("chat");
    const firstQ = FIELDS[0].q;
    setMessages([
      {
        role: "assistant",
        content:
          "Assalam-o-Alaikum, and welcome to NCOT. I'm here to ask a few questions so our team can understand how best to help. This is not a diagnosis \u2014 just a way to get you to the right service quickly. There are no wrong answers, and you can say \"not sure\" any time.\n\n" +
          firstQ,
      },
    ]);
  };

  const handleSend = async () => {
    if (!input.trim() || loading) return;
    const userText = input.trim();
    const currentField = FIELDS[stepIndex];

    const newMessages = [...messages, { role: "user", content: userText }];
    setMessages(newMessages);
    setInput("");
    setLoading(true);

    const updatedRecord = { ...record, [currentField.key]: userText };
    setRecord(updatedRecord);

    // Live mid-screening check: surface a banner the moment a risk signal
    // appears, without stopping the flow. Caregiver still answers all
    // questions; staff just don't have to wait until the end to see it.
    if (currentField.key === "seizures") {
      const t = userText.toLowerCase();
      const saysYes = t.includes("yes") || t.includes("epilep");
      const saysActive = t.includes("active") || t.includes("uncontrolled") || t.includes("abhi") || t.includes("aaj") || t.includes("today");
      const saysControlled = t.includes("controlled") || t.includes("stopped") || t.includes("years ago") || t.includes("khatam");
      if (saysYes && (saysActive || !saysControlled)) {
        setLiveFlag("Possible active seizure activity reported — verify urgently.");
      }
    } else if (currentField.key === "behavior" || currentField.key === "main_concern") {
      const check = detectSafetyRisk(userText);
      if (check.risk) {
        setLiveFlag(`Safety-risk language detected ("${check.matched}") — will be reviewed in final triage.`);
      }
    }

    const nextIndex = stepIndex + 1;

    if (nextIndex >= FIELDS.length) {
      // Done collecting - generate warm closing + compute triage
      const result = computeTriage(updatedRecord);
      setTriage(result);

      // Send to backend independently of the closing-message call below —
      // a Claude API hiccup should never block the actual data submission,
      // and vice versa. This is the call that actually gets the record to
      // Dr. Fazal's Sheet + inbox; everything else here is just UI copy.
      setSubmitStatus("sending");
      submitToBackend(updatedRecord, result)
        .then(() => setSubmitStatus("sent"))
        .catch((err) => {
          console.error("NCOT backend submission failed:", err);
          setSubmitStatus("failed");
        });

      try {
        const closing = await callClaude(
          [
            {
              role: "user",
              content: `You are closing out an intake conversation for an NGO (NCOT) serving special-needs children and adults in Karachi. The caregiver just finished answering all screening questions. Write a brief (2-3 sentence), warm, reassuring closing message in plain conversational English. Do NOT mention diagnosis, do NOT give clinical advice, do NOT promise specific timelines. Just thank them and let them know their information has been recorded for the NCOT team to review. ${result.tier === "URGENT" ? "Also gently let them know that based on what they shared, a staff member will reach out to them very soon, today if possible, and that if there is any immediate danger they should not wait and should contact emergency services or come to the nearest facility directly." : "Let them know the team will review and follow up regarding next steps."}`,
            },
          ],
          "You write warm, plain-language, non-clinical closing messages for a special-needs NGO intake bot. No markdown, no headers, just 2-3 sentences."
        );
        setMessages((m) => [...m, { role: "assistant", content: closing }]);
      } catch (e) {
        setMessages((m) => [
          ...m,
          {
            role: "assistant",
            content:
              "Thank you, that's everything we need for now. Your information has been recorded and our team will follow up with you soon.",
          },
        ]);
      }
      setLoading(false);
      setStage("summary");
      return;
    }

    setStepIndex(nextIndex);
    const nextQ = FIELDS[nextIndex].q;
    setMessages((m) => [...m, { role: "assistant", content: nextQ }]);
    setLoading(false);
  };

  const progress = Math.min(
    100,
    Math.round((stepIndex / FIELDS.length) * 100)
  );

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#F6F3EC",
        fontFamily:
          "'Segoe UI', -apple-system, BlinkMacSystemFont, sans-serif",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        padding: "0",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: 560,
          minHeight: "100vh",
          background: "#FFFFFF",
          boxShadow: "0 0 40px rgba(15,61,58,0.06)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <div
          style={{
            background: "#0F3D3A",
            color: "#F6F3EC",
            padding: "24px 28px 20px 28px",
          }}
        >
          <div style={{ fontSize: 13, letterSpacing: 1.5, opacity: 0.7, textTransform: "uppercase" }}>
            NCOT &middot; Community Outreach
          </div>
          <div style={{ fontSize: 24, fontWeight: 600, marginTop: 4 }}>
            Intake &amp; Screening
          </div>
          {stage === "chat" && (
            <div style={{ marginTop: 16 }}>
              <div
                style={{
                  height: 4,
                  background: "rgba(246,243,236,0.2)",
                  borderRadius: 2,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${progress}%`,
                    background: "#C9A14A",
                    transition: "width 0.4s ease",
                  }}
                />
              </div>
              <div style={{ fontSize: 12, opacity: 0.65, marginTop: 6 }}>
                {FIELDS[stepIndex]?.section}
              </div>
            </div>
          )}
        </div>

        {liveFlag && (
          <div
            style={{
              background: "#FBEAEA",
              borderBottom: "1px solid #D98A8A",
              color: "#A23B3B",
              fontSize: 13,
              fontWeight: 600,
              padding: "10px 20px",
            }}
          >
            ⚠ Staff alert: {liveFlag}
          </div>
        )}

        {/* Body */}
        {stage === "intro" && (
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              justifyContent: "center",
              padding: "40px 32px",
              gap: 20,
            }}
          >
            <div style={{ fontSize: 18, lineHeight: 1.6, color: "#1A2E2C" }}>
              This short conversation helps our team understand your child or family member's needs before your visit.
            </div>
            <div style={{ fontSize: 15, lineHeight: 1.7, color: "#5C6B69" }}>
              It takes about 5 minutes. Your answers are reviewed by our clinical team only \u2014 this is not a diagnosis, and nothing here replaces an in-person evaluation.
            </div>
            <button
              onClick={startIntake}
              style={{
                marginTop: 12,
                background: "#0F3D3A",
                color: "#F6F3EC",
                border: "none",
                borderRadius: 10,
                padding: "16px 24px",
                fontSize: 16,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Begin Screening
            </button>
          </div>
        )}

        {stage === "chat" && (
          <>
            <div
              ref={scrollRef}
              style={{
                flex: 1,
                overflowY: "auto",
                padding: "24px 20px",
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              {messages.map((m, i) => (
                <div
                  key={i}
                  style={{
                    alignSelf: m.role === "user" ? "flex-end" : "flex-start",
                    maxWidth: "82%",
                    background: m.role === "user" ? "#0F3D3A" : "#F0ECE0",
                    color: m.role === "user" ? "#F6F3EC" : "#1A2E2C",
                    padding: "12px 16px",
                    borderRadius: 14,
                    fontSize: 15,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {m.content}
                </div>
              ))}
              {loading && (
                <div
                  style={{
                    alignSelf: "flex-start",
                    color: "#8A9290",
                    fontSize: 14,
                    padding: "8px 4px",
                  }}
                >
                  typing&hellip;
                </div>
              )}
            </div>
            <div
              style={{
                padding: "14px 16px",
                borderTop: "1px solid #EDEAE0",
                display: "flex",
                gap: 10,
              }}
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSend()}
                placeholder="Type your answer..."
                style={{
                  flex: 1,
                  border: "1px solid #DCD7C8",
                  borderRadius: 10,
                  padding: "12px 14px",
                  fontSize: 15,
                  outline: "none",
                }}
              />
              <button
                onClick={handleSend}
                disabled={loading || !input.trim()}
                style={{
                  background: !input.trim() || loading ? "#C8CFCE" : "#0F3D3A",
                  color: "#F6F3EC",
                  border: "none",
                  borderRadius: 10,
                  padding: "0 20px",
                  fontSize: 15,
                  fontWeight: 600,
                  cursor: !input.trim() || loading ? "default" : "pointer",
                }}
              >
                Send
              </button>
            </div>
          </>
        )}

        {stage === "summary" && triage && (
          <div style={{ padding: "24px 20px", display: "flex", flexDirection: "column", gap: 16 }}>
            <div
              ref={scrollRef}
              style={{
                maxHeight: 280,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 10,
                paddingBottom: 8,
              }}
            >
              {messages.map((m, i) => (
                <div
                  key={i}
                  style={{
                    alignSelf: m.role === "user" ? "flex-end" : "flex-start",
                    maxWidth: "82%",
                    background: m.role === "user" ? "#0F3D3A" : "#F0ECE0",
                    color: m.role === "user" ? "#F6F3EC" : "#1A2E2C",
                    padding: "10px 14px",
                    borderRadius: 12,
                    fontSize: 14,
                    lineHeight: 1.5,
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {m.content}
                </div>
              ))}
            </div>

            <div
              style={{
                fontSize: 13,
                padding: "10px 14px",
                borderRadius: 10,
                background:
                  submitStatus === "failed" ? "#FBEAEA" :
                  submitStatus === "sent" ? "#EAF2EF" : "#F0ECE0",
                color:
                  submitStatus === "failed" ? "#A23B3B" :
                  submitStatus === "sent" ? "#2E6B5C" : "#5C6B69",
                fontWeight: submitStatus === "failed" ? 700 : 500,
              }}
            >
              {submitStatus === "sending" && "Sending record to NCOT team…"}
              {submitStatus === "sent" && "✓ Record sent to NCOT team."}
              {submitStatus === "failed" &&
                "⚠ This record could NOT be sent automatically. Please call NCOT directly or have staff retrieve this screen, especially if this is urgent."}
            </div>

            <div
              style={{
                background: triage.tier === "URGENT" ? "#FBEAEA" : "#EAF2EF",
                border: `1px solid ${triage.tier === "URGENT" ? "#D98A8A" : "#A9C9BE"}`,
                borderRadius: 12,
                padding: 18,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  letterSpacing: 1,
                  textTransform: "uppercase",
                  color: triage.tier === "URGENT" ? "#A23B3B" : "#2E6B5C",
                  fontWeight: 700,
                }}
              >
                Triage Result &mdash; Staff View
              </div>
              <div
                style={{
                  fontSize: 22,
                  fontWeight: 700,
                  color: triage.tier === "URGENT" ? "#A23B3B" : "#1A2E2C",
                  marginTop: 4,
                }}
              >
                {triage.tier}
              </div>
              <div style={{ fontSize: 14, marginTop: 8, color: "#3A4644" }}>
                <strong>Suggested pathway:</strong> {triage.pathway}
              </div>
              {triage.addOns.length > 0 && (
                <div style={{ fontSize: 14, marginTop: 4, color: "#3A4644" }}>
                  <strong>Add-on:</strong> {triage.addOns.join(", ")}
                </div>
              )}
              {triage.flags.length > 0 && (
                <div style={{ fontSize: 13, marginTop: 10, color: "#5C6B69" }}>
                  <strong>Flags:</strong>
                  <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
                    {triage.flags.map((f, i) => (
                      <li key={i}>{f}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <details style={{ fontSize: 13, color: "#5C6B69" }}>
              <summary style={{ cursor: "pointer", fontWeight: 600, color: "#1A2E2C" }}>
                Full record (for staff)
              </summary>
              <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                {FIELDS.map((f) => (
                  <div key={f.key}>
                    <strong>{f.q.split("?")[0]}:</strong> {record[f.key] || "\u2014"}
                  </div>
                ))}
              </div>
            </details>

            <div style={{ fontSize: 12, color: "#8A9290", textAlign: "center", marginTop: 4 }}>
              This screening does not constitute a diagnosis. Final pathway and care decisions are made by NCOT clinical staff.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
