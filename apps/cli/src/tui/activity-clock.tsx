import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { screenReaderEnabled } from './theme.js'

const ClockContext = createContext(0)

/** One timer for every visible activity indicator; idle and accessible mode allocate none. */
export function ActivityClock({ active, children }: { active: boolean; children: ReactNode }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active || screenReaderEnabled()) return
    const timer = setInterval(() => setNow(Date.now()), 90)
    return () => clearInterval(timer)
  }, [active])
  return <ClockContext value={now}>{children}</ClockContext>
}

export function useActivityClock(): number { return useContext(ClockContext) }
