/* CKH Teacher Interview Form - shared rules text (migration_57).
 *
 * One source for the exam rules, used by:
 *   - the candidate instruction screen (interview-form.html)
 *   - Email 1, the written-form invitation (js/emailservice.js)
 *   - the admin "Preview email" panels
 *
 * {MINUTES} inside an item is replaced with INTERVIEW_FORM_MINUTES
 * (js/interview-questions.js) at render time.
 */
window.CKH_INTERVIEW_RULES = {
  items: [
    'You have {MINUTES} minutes to answer 24 questions in three parts. The timer starts when you press Start and cannot be paused.',
    'Answer in your own words, in the boxes provided. You can move between parts with Previous and Next, and review everything before submitting.',
    'Your answers save automatically as you type. If you close the page or lose connection, reopen this link to continue the same attempt - it never resets your timer.',
    'Do not leave the exam screen. Leaving once shows a warning; leaving a second time submits your interview automatically with the answers you have typed.',
    'Copying, pasting, printing and screen-capture shortcuts are disabled. Pasted text is detected and counted.',
    'You have one attempt only. Once submitted, the interview cannot be reopened or retaken.',
    'Use a laptop or computer if you can - phones work, but a bigger screen makes 24 written answers much easier.'
  ],
  honesty: 'These checks are a deterrent, not a guarantee - please answer honestly and in your own words.',

  // Plain-text block for emails (one rule per line, "- " bullets).
  text(minutes) {
    const m = minutes || (window.CKH_INTERVIEW && window.CKH_INTERVIEW.INTERVIEW_FORM_MINUTES) || 30;
    return this.items.map(i => '- ' + i.split('{MINUTES}').join(String(m))).join('\n');
  },

  // Same rules as HTML list items for the instruction screen.
  html(minutes) {
    const m = minutes || (window.CKH_INTERVIEW && window.CKH_INTERVIEW.INTERVIEW_FORM_MINUTES) || 30;
    return this.items.map(i => `<li>${String(i).split('{MINUTES}').join(String(m)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</li>`).join('');
  }
};
