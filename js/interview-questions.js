/* CKH Teacher Interview Form - shared question bank.
 *
 * Used by BOTH the candidate page (interview-form.html) and the admin marking
 * page (admin/interview-answers.html) so the two always agree on the questions,
 * their order and their ids. Answers are stored keyed by `id`.
 *
 * Candidates see each part's questions numbered 1, 2, 3 ... within the part.
 * Display part titles differ from the source document's internal letters:
 *   internal 'A' -> "Part A"   (general questions, incl. former H items)
 *   internal 'B' -> "Part B"   (teaching staff - subject teachers)
 *   internal 'S' -> "Part C"   (scenario-based questions)
 *   internal 'H' -> legacy only: labels answers saved by the previous version
 *                   (H2, H4, H6 were dropped; H1/H3/H5/H7 moved to Part A)
 *
 * INTERVIEW_FORM_MINUTES is the single client-side source for the time limit;
 * the authoritative deadline is computed server-side by _ivf_minutes()
 * (migration_58).
 */
(function () {
  'use strict';

  const INTERVIEW_FORM_MINUTES = 40;

  // Internal part ids -> what the candidate sees. 'H' is kept ONLY so answers
  // saved under the previous question set still render under their original
  // part heading on the admin page - it is not part of the live exam.
  const PARTS = {
    A: { title: 'Part A', subtitle: 'General questions' },
    B: { title: 'Part B', subtitle: 'Teaching practice' },
    S: { title: 'Part C', subtitle: 'Scenario-based questions' },
    H: { title: 'Part C', subtitle: 'Safeguarding, ethics and professional conduct (earlier version)' }
  };

  const QUESTIONS = [
    // ---- Part A: general questions (6 original + H1/H3/H5/H7 moved here) ----
    { part: 'A', id: 'A2',  question: 'What interests you about working with CKH International School?' },
    { part: 'A', id: 'A6',  question: 'Describe a professional achievement of which you are particularly proud.' },
    { part: 'A', id: 'A7',  question: 'Tell us about a challenging situation at work and how you handled it.' },
    { part: 'A', id: 'A9',  question: 'How do you respond to constructive feedback or disagreements with colleagues?' },
    { part: 'A', id: 'A10', question: 'How would you contribute to a respectful, inclusive and learner-centred school community?' },
    { part: 'A', id: 'A11', question: 'What does professionalism mean when working remotely with learners, parents and colleagues?' },
    { part: 'A', id: 'H1', question: 'What does safeguarding mean in an online school environment?' },
    { part: 'A', id: 'H3', question: 'How would you maintain appropriate professional boundaries when communicating with learners online?' },
    { part: 'A', id: 'H5', question: 'How would you ensure that learners are treated fairly and respectfully regardless of background or ability?' },
    { part: 'A', id: 'H7', question: 'How would you report a safeguarding concern or suspected breach of school policy?' },

    // ---- Part B: teaching staff - subject teachers ----
    { part: 'B', id: 'B2',  question: 'How do you plan a lesson with clear learning objectives and measurable outcomes?' },
    { part: 'B', id: 'B3',  question: 'How do you adapt your teaching to support learners with different abilities and learning needs?' },
    { part: 'B', id: 'B4',  question: 'Describe how you check understanding during a lesson and respond when learners are struggling.' },
    { part: 'B', id: 'B6',  question: 'How do you use questioning, discussion and collaborative activities to develop deeper understanding?' },
    { part: 'B', id: 'B7',  question: 'How do you assess, record and communicate learner progress?' },
    { part: 'B', id: 'B8',  question: 'How would you support a learner who repeatedly misses lessons or fails to submit assignments?' },
    { part: 'B', id: 'B9',  question: 'How do you maintain positive behaviour and manage disruption in a virtual classroom?' },
    { part: 'B', id: 'B11', question: 'How do you support learners who are developing proficiency in the language of instruction?' },
    { part: 'B', id: 'B12', question: 'How do you communicate professionally with parents about progress or concerns?' },
    { part: 'B', id: 'B13', question: 'What steps would you take to protect learner information and maintain safeguarding standards online?' },
    { part: 'B', id: 'B14', question: 'How do you use digital tools, interactive resources and AI responsibly in teaching?' },

    // ---- Part C (internal S): scenario-based questions - one answer box each ----
    { part: 'S', id: 'S2',
      scenario: 'During an online lesson, one student repeatedly interrupts you, makes inappropriate comments in the chat box, and distracts other learners.',
      consider: [
        'How would you manage the situation without disrupting the lesson?',
        'What disciplinary measures would you take?',
        'How would you prevent similar behaviour in future lessons?'
      ] },
    { part: 'S', id: 'S5',
      scenario: 'You are halfway through an important lesson when your internet connection suddenly fails.',
      consider: [
        'What steps would you take?',
        'How would you communicate with your learners?',
        'How would you ensure that the lesson objectives are achieved?'
      ] },
    { part: 'S', id: 'S6',
      scenario: 'A parent contacts you five minutes after the lesson begins, explaining that their child cannot log into the learning platform.',
      consider: [
        'How would you assist the learner?',
        'What alternative arrangements would you make?',
        'How would you ensure the learner does not miss important content?'
      ] },
    { part: 'S', id: 'S7',
      scenario: 'You are conducting an online examination when several students report that the assessment platform has stopped working.',
      consider: [
        'How would you respond?',
        'How would you maintain examination integrity?',
        'What alternative assessment arrangements would you consider?'
      ] },
    { part: 'S', id: 'S9',
      scenario: 'You have an online class with learners who have different academic abilities and learning speeds.',
      consider: [
        'How would you plan your lesson?',
        'How would you challenge advanced learners while supporting struggling learners?',
        'How would you ensure everyone achieves the learning objectives?'
      ] },
    { part: 'S', id: 'S11',
      scenario: 'A parent sends you an angry message claiming that their child is not improving despite attending your online lessons.',
      consider: [
        'How would you respond?',
        'What evidence would you present to demonstrate the learner\'s progress?',
        'What action plan would you develop?'
      ] },
    { part: 'S', id: 'S12',
      scenario: 'During a live lesson, a learner sends you a private message suggesting that they feel unsafe at home.',
      consider: [
        'How would you respond?',
        'What safeguarding procedures would you follow?',
        'Who would you report the concern to?'
      ] },
    { part: 'S', id: 'S13',
      scenario: 'A parent requests your personal WhatsApp number so that their child can contact you directly outside school hours.',
      consider: [
        'How would you respond?',
        'What professional boundaries would you maintain?',
        'How would you facilitate appropriate communication?'
      ] }
  ];

  /* Questions dropped from the live bank but kept so answers saved by the
   * previous version (H2/H4/H6) still show their original wording on the
   * admin page. H1/H3/H5/H7 are NOT here - they moved to Part A unchanged.
   * Stored data is never rewritten; this is display-only. */
  const LEGACY_QUESTIONS = [
    { part: 'H', id: 'H2', question: 'What would you do if a learner disclosed information suggesting they may be at risk of harm?' },
    { part: 'H', id: 'H4', question: 'What would you do if a colleague shared student information or images without proper authorisation?' },
    { part: 'H', id: 'H6', question: 'Why is confidentiality important, and what information should never be shared through personal channels?' }
  ];

  // Staff Interview Guide scorecard (admin/interview-answers.html).
  // `key` matches the column name in interview_assessments.
  const SCORECARD = [
    { key: 'score_qualifications',   label: 'Relevant qualifications and experience',            max: 15 },
    { key: 'score_role_knowledge',   label: 'Role-specific knowledge and technical competence',  max: 20 },
    { key: 'score_communication',    label: 'Communication and interpersonal skills',            max: 15 },
    { key: 'score_problem_solving',  label: 'Problem-solving and decision-making',               max: 10 },
    { key: 'score_digital',          label: 'Digital literacy and online working skills',        max: 10 },
    { key: 'score_safeguarding',     label: 'Safeguarding, ethics and confidentiality',          max: 15 },
    { key: 'score_teamwork',         label: 'Teamwork, adaptability and professionalism',        max: 10 },
    { key: 'score_practical',        label: 'Practical assessment (live demo lesson)',           max: 5  }
  ];

  const TOTAL_MAX = SCORECARD.reduce((sum, c) => sum + c.max, 0); // 100

  function interpretation(total) {
    if (total == null || isNaN(total)) return '';
    if (total >= 85) return 'Strongly recommended';
    if (total >= 75) return 'Recommended';
    if (total >= 60) return 'Further consideration';
    return 'Not recommended';
  }

  // Questions grouped by part, each with its display number (1..n within part).
  function questionsByPart() {
    const order = ['A', 'B', 'S'];
    return order.map(part => ({
      part,
      title: PARTS[part].title,
      subtitle: PARTS[part].subtitle,
      questions: QUESTIONS.filter(q => q.part === part).map((q, i) => ({
        ...q,
        number: i + 1
      }))
    }));
  }

  function questionById(id) {
    return QUESTIONS.find(q => q.id === id) || null;
  }

  // Look up a question that only exists in an older submission (dropped ids).
  function legacyQuestionById(id) {
    return LEGACY_QUESTIONS.find(q => q.id === id) || null;
  }

  function defaultEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* Shared prompt markup: a plain question renders its text; a scenario
   * question renders the scenario, then "Consider:" and the bullets on
   * separate lines. Used by the exam screen, the review screen and the admin
   * answers page so all three show identical wording. `escFn` lets each page
   * reuse its own escaping helper. */
  function promptHtml(q, escFn) {
    const e = typeof escFn === 'function' ? escFn : defaultEsc;
    if (q && q.scenario) {
      return `<div class="q-text"><strong>Scenario:</strong> ${e(q.scenario)}</div>` +
        `<div class="q-consider"><div class="qc-label">Consider:</div><ul class="qc-list">` +
        (q.consider || []).map(b => `<li>${e(b)}</li>`).join('') +
        `</ul></div>`;
    }
    return `<div class="q-text">${e(q && q.question)}</div>`;
  }

  const CKHInterview = {
    INTERVIEW_FORM_MINUTES,
    PARTS,
    QUESTIONS,
    LEGACY_QUESTIONS,
    SCORECARD,
    TOTAL_MAX,
    interpretation,
    questionsByPart,
    questionById,
    legacyQuestionById,
    promptHtml
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CKHInterview;
  if (typeof window !== 'undefined') window.CKH_INTERVIEW = CKHInterview;
})();
