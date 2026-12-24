import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { vi } from 'vitest';
import { Dialog } from './components/ui';

function Form({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  return (
    // A new onClose on every render, as most callers pass one.
    <Dialog title="Add a document type" onClose={() => onClose()}>
      <input aria-label="Code" value={code} onChange={(e) => setCode(e.target.value)} />
      <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
    </Dialog>
  );
}

describe('pop-up forms', () => {
  it('starts in the first field and keeps the cursor where the person is typing', () => {
    render(<Form onClose={() => {}} />);
    expect(screen.getByLabelText('Code')).toHaveFocus();
    const name = screen.getByLabelText('Name');
    name.focus();
    for (const text of ['C', 'CA', 'CAS', 'CASH']) fireEvent.change(name, { target: { value: text } });
    expect(name).toHaveFocus();
    expect(name).toHaveValue('CASH');
  });

  it('still closes with Escape after the form has changed', () => {
    const onClose = vi.fn();
    render(<Form onClose={onClose} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Cash request' } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
