import { db, doc, getDoc } from '../../../lib/firebase'
import { pickClientName } from './clientName'

/** Client name of a project: from the project, else its customer record, else the project title. */
export async function fetchClientName(projectId: string): Promise<string> {
  const p = (await getDoc(doc(db, 'projects', projectId))).data()
  if (!p) return ''
  const own = pickClientName(p.customerName)
  if (own) return own
  const customer = p.customerId ? (await getDoc(doc(db, 'customers', p.customerId))).data() : undefined
  return pickClientName(customer?.name, p.title)
}
