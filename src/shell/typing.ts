/** Fields that bring up the on-screen keyboard. */
export const TYPED = 'input:not([type=checkbox], [type=radio], [type=range], [type=button], [type=submit], [type=file]), textarea';

/** Whether an on-screen keyboard is probably there, or on its way. */
export const typing = () => Boolean(document.activeElement?.matches(TYPED) && window.matchMedia?.('(pointer: coarse)').matches);
