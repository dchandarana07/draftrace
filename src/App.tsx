import { lazy, Suspense, useEffect, type ReactNode } from 'react'
import { Routes, Route, Navigate, useLocation } from 'react-router-dom'
import Student from './pages/Student'
import Quiz from './pages/Quiz'
import { PageLoadBoundary } from './components/PageLoadBoundary'

// The instructor pages and the coding-assignment entry load on demand, like
// the /instructor/code pages: every student opening the writing page or a
// quiz link no longer downloads the report, roster and setup screens.
const InstructorAssignments = lazy(() => import('./pages/InstructorAssignments'))
const InstructorList = lazy(() => import('./pages/InstructorList'))
const InstructorDetail = lazy(() => import('./pages/InstructorDetail'))
const InstructorAccounts = lazy(() => import('./pages/InstructorAccounts'))
const CodeEntry = lazy(() => import('./pages/CodeEntry'))

const codePage = (name: 'InstructorCodeRoster' | 'InstructorCodeAttempt' | 'InstructorCodeSetup' | 'StudentCodeRecord') =>
  lazy(() => import('./pages/code/routes').then((m) => ({ default: m[name] })))
const InstructorCodeRoster = codePage('InstructorCodeRoster')
const InstructorCodeAttempt = codePage('InstructorCodeAttempt')
const InstructorCodeSetup = codePage('InstructorCodeSetup')
const StudentCodeRecord = codePage('StudentCodeRecord')
const opening = <p className="p-8 text-sm text-slate-600 dark:text-slate-400">Loading…</p>

/** A page loaded on demand. If its file cannot be fetched (a redeploy
 *  replaced it, or the connection dropped) the boundary offers a reload
 *  instead of a blank screen. Moving to another path clears the message. */
function LazyPage({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  return (
    <PageLoadBoundary resetKey={pathname}>
      <Suspense fallback={opening}>{children}</Suspense>
    </PageLoadBoundary>
  )
}

/** SPA navigations keep the previous scroll offset by default — a report opened
 *  from far down a roster would start mid-page. Reset to top on every route
 *  change (browser Back/Forward restores its own positions natively). */
function ScrollToTop() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}

export default function App() {
  return (
    <>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<Student />} />
        <Route path="/write" element={<Student />} />
        {/* Anonymous in-class quiz — short, neutral path for the projector QR. */}
        <Route path="/q/:token" element={<Quiz />} />
        {/* Coding assignment link; the workspace itself is the separate /ide/ page. */}
        <Route path="/c/:token" element={<LazyPage><CodeEntry /></LazyPage>} />
        <Route path="/c/:token/record/:attemptId" element={<LazyPage><StudentCodeRecord /></LazyPage>} />
        <Route path="/instructor/code/:assignmentId" element={<LazyPage><InstructorCodeRoster /></LazyPage>} />
        <Route path="/instructor/code/:assignmentId/attempts/:attemptId" element={<LazyPage><InstructorCodeAttempt /></LazyPage>} />
        <Route path="/instructor/code/:assignmentId/setup" element={<LazyPage><InstructorCodeSetup /></LazyPage>} />
        <Route path="/instructor" element={<LazyPage><InstructorAssignments /></LazyPage>} />
        <Route path="/instructor/accounts" element={<LazyPage><InstructorAccounts /></LazyPage>} />
        <Route path="/instructor/assignments/:assignmentId" element={<LazyPage><InstructorList /></LazyPage>} />
        <Route path="/instructor/sessions/:id" element={<LazyPage><InstructorDetail /></LazyPage>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}
