import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Welcome } from '../src/home/Welcome';

describe('public welcome page', () => {
  it('introduces hotspot services and links operators to sign in', () => {
    render(<Welcome />);

    expect(screen.getByRole('heading', { name: /run your hotspot business with clarity/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Plans & access' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Vouchers & customers' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Payments & reports' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Network operations' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /operator sign in|open operator portal/i }))
      .toHaveLength(3);
    expect(screen.getAllByRole('link', { name: /operator sign in|open operator portal/i })[0])
      .toHaveAttribute('href', '/admin');
  });
});
