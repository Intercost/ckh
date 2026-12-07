/* CKH Teacher Interview Form - shared question bank.
 *
 * Used by BOTH the candidate page (interview-form.html) and the admin marking
 * page (admin/interview-answers.html) so the two always agree on the questions,
 * their order and their ids. Answers are stored keyed by `id`.
 *
 * Candidates see each part's questions numbered 1, 2, 3 ... within the part.
 * Display part titles differ from the source document's internal letters:
 *   internal 'A' -> "Part A"   (general questions)
 *   internal 'B' -> "Part B"   (teaching staff - subject teachers)
 *   internal 'H' -> "Part C"   (safeguarding, ethics and professional conduct)
 *
 * INTERVIEW_FORM_MINUTES is the single client-side source for the time limit;
 * the authoritative deadline is computed server-side in migration_56.
 */
(function () {
  'use strict';

  const INTERVIEW_FORM_MINUTES = 30;

  // Internal part ids -> what the candidate sees.
  const PARTS = {
    A: { title: 'Part A', subtitle: 'General questions' },
    B: { title: 'Part B', subtitle: 'Teaching practice' },
    H: { title: 'Part C', subtitle: 'Safeguarding, ethics and professional conduct' }
  };

  const QUESTIONS = [
    // ---- Part A: general questions ----
    { part: 'A', id: 'A2',  question: 'What interests you about working with CKH International School?' },
    { part: 'A', id: 'A6',  question: 'Describe a professional achievement of which you are particularly proud.' },
    { part: 'A', id: 'A7',  question: 'Tell us about a challenging situation at work and how you handled it.' },
    { part: 'A', id: 'A9',  question: 'How do you respond to constructive feedback or disagreements with colleagues?' },
    { part: 'A', id: 'A10', question: 'How would you contribute to a respectful, inclusive and learner-centred school community?' },
    { part: 'A', id: 'A11', question: 'What does professionalism mean when working remotely with learners, parents and colleagues?' },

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

    // ---- Part C (internal H): safeguarding, ethics and professional conduct ----
    { part: 'H', id: 'H1', question: 'What does safeguarding mean in an online school environment?' },
    { part: 'H', id: 'H2', question: 'What would you do if a learner disclosed information suggesting they may be at risk of harm?' },
    { part: 'H', id: 'H3', question: 'How would you maintain appropriate professional boundaries when communicating with learners online?' },
    { part: 'H', id: 'H4', question: 'What would you do if a colleague shared student information or images without proper authorisation?' },
    { part: 'H', id: 'H5', question: 'How would you ensure that learners are treated fairly and respectfully regardless of background or ability?' },
    { part: 'H', id: 'H6', question: 'Why is confidentiality important, and what information should never be shared through personal channels?' },
    { part: 'H', id: 'H7', question: 'How would you report a safeguarding concern or suspected breach of school policy?' }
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
    const order = ['A', 'B', 'H'];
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

  const CKHInterview = {
    INTERVIEW_FORM_MINUTES,
    PARTS,
    QUESTIONS,
    SCORECARD,
    TOTAL_MAX,
    interpretation,
    questionsByPart,
    questionById
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = CKHInterview;
  if (typeof window !== 'undefined') window.CKH_INTERVIEW = CKHInterview;
})();
