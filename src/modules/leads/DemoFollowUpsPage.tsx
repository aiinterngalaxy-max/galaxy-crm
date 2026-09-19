import { useState } from 'react'
import { ArrowLeft, Phone, MapPin, Search, X } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { Badge } from '../../components/ui/Badge'
import { useGoBack } from '../../hooks/useGoBack'

// Static import of the "Demo update - 2025 demo" list (Aug-Dec 2025) — a
// one-off historical record, not live Firestore data, so it's hardcoded
// here rather than seeded into the leads collection (that path kept
// hitting dead ends: no email/password account to run the import script,
// and the New Lead form's submit wouldn't fire under browser automation).
// [name, phone, location, visitor, remark]
const rows: [string, string, string, string, string][] = [
  ['Kala', '8080647900', 'River casa rio lodha pallava kalyan shilphata road dombivali east', 'Aniket', ''],
  ['Vinayak kharkar', '9773368535', 'ulwe', 'sai / karan', ''],
  ['Avinash kad', '9920297676', 'kharghar navi mumbai', 'sai / karan', ''],
  ['Nadeem khatri', '8692844786', 'mira road east', 'Dheeraj', ''],
  ['praveen', '9372143908', 'Kurla madhar deri road', '', ''],
  ['surdrna', '8291750092', 'bhayendar west', 'dheeraj/aniket', 'not sended quote, Quotation has not been created yet'],
  ['ashish thakkar', '9892266336', 'Ghatkopar east', 'aniket / ashish', ''],
  ['Atul mirani', '9819001988', 'Andheri', '', 'no requirement'],
  ['Mujahid', '9769410210', 'Oshiwara', 'sai / karan', 'not sended quote and, Quotation has not been created yet; no chats'],
  ['Ragunath aparaj', '9769108106', 'powai', 'krish / sakshi', 'done'],

  ['Vikas', '7428021825', 'Sakinaka', 'office', 'no chats'],
  ['deepak', '9766524755', 'pune', 'google meet', 'no quote create'],
  ['vikrant', '7021533943', 'thane west', 'sai / karan', 'Need to call, not sended quote — will give update'],
  ['aman pant', '9619716835', 'Andheri west', '', ''],
  ['Vikram', '9930905134', 'thane west', 'sai / karan', 'mam coordinating'],
  ['Ariha signature', '9820422118', 'goregaon west', 'karan', 'not sended quote and, Quotation has not been created yet'],
  ["vernath d'souza", '9820304420', 'navi mumbai', '', 'make quote but not sended'],
  ['Amitesh sinha', '9223529530', 'Thane', '', 'not sended quote and, Quotation has not been created yet'],
  ['Sachine', '9920112380', 'Powai', '', 'not sended quote and, Quotation has not been created yet'],
  ['Phillip baby', '9833662135', '', '', 'not sended quote and, Quotation has not been created yet'],
  ['Mamta', '9619069662', 'Hajiali', 'office', 'not sended quote and, Quotation has not been created yet'],
  ['Zoha', '8879214178', 'Andheri west', '', ''],
  ['Raju', '9819064944', '', 'Office', 'not sended quote and, Quotation has not been created yet'],
  ['Rajiv', '9821121471', 'Lodha worli', 'Office', 'conversation ongoing'],
  ['Surendra', '8976318487', 'Powai', 'sai / yash', 'not sended quote, created quote but in quotation written CLOSED'],
  ['Dattata prasad', '9892905288', 'Mulund', 'sai / yash', 'not sended quote, created quote'],
  ['Manish odeka', '9987500053', 'Powai sillicon', '', 'sended quote'],
  ['Tarun', '9820843988', 'santacruz west', '', 'quote create, not sent to client'],
  ['Viral patel', '9773308553', 'Mulund', 'office', 'quote create, not sent to client'],
  ['Jay vora', '7738471172', 'thane west', 'karan+aniket', 'quote create, not sent to client'],
  ['Kamlesh shah', '9820074106', 'Malad west', 'office', 'he is in meeting'],
  ['Nilesh panchal', '9004966665', 'Mira road', '', 'done'],
  ['M DK', '9769967398', 'Oberoi sky city E tower', 'Aniket / sai', ''],

  ['Ravi', '9425054277', 'Andheri west', 'karan / sai', ''],
  ['Chinmay', '9870787822', 'wadala east', '', 'quote share, no response'],
  ['Altaf hussain', '9136058451', 'Mira road east', 'Dheeraj', 'meeting done'],
  ['Rohit', '9324620021', 'Vileparle east', '', 'msg sent'],
  ['Rachana harlalka', '9920590765', 'Malad east', '', 'msg sent'],
  ['Rahul', '7666350435', 'Koparkhairane', 'sai / karan', 'msg sent'],
  ['shreyance (ketan sir)', '9820974209', 'chembur', 'sai / karan', 'msg sent'],
  ['Abhay panchal', '7219469400', '', '', ''],
  ['Rohit', '9324620021', 'Borivali east', 'krish', ''],
  ['Rohit', '9820516615', 'Thane west', '', 'not required'],
  ['Arvinad ambokar', '8108343439', 'Malad east', 'sai / karan', 'not required'],
  ['Mohit (meta)', '9953781158', 'Ghansoli', 'sai / karan', 'not required'],

  ['Madhu chopra', '9820601408', 'Powai', 'Karan', 'not req'],
  ['Waseem mamdani', '8291006434', 'jogeshwari west', 'Dheeraj', 'not req'],
  ['Dr.vin', '8779696566', '', 'office visit', 'not req'],
  ['Abhishek singh', '9768124363', 'Vikhroli east', 'karan / vinayak mali', 'He is an interior designer'],
  ['vikrant mahatre', '9373317683', 'Vikhroli east', 'karan / vinayak mali', 'msg sent'],
  ['Harshini iyer', '9653469224', 'Bandra (east)', 'krish / anushka', 'She is an interior designer'],
  ['Akhil dokania', '9967607225', 'Wadala east', '', 'msg sent'],
  ['Sarthak', '8779635274', 'Thane west', '', 'not req'],
  ['Arjun', '8199919997', 'Bhayendar', '', 'ring'],

  ['Rohan jinwala', '9106533735', 'Surat', 'karan', 'not req'],
  ['jayanti gala', '9867606258', 'Ghatkopar (E)', 'Karan', ''],
  ['Ritesh sharma', '9693411573', 'Malad west', 'karan', ''],
  ['Vijay menon', '9987616029', '', '', ''],
  ['Santosh shirke', '9867524017', 'Borivali', 'sai / karan', ''],
]

// Month boundaries by row index (0-based, first row of each month).
const monthBreaks: { at: number; label: string }[] = [
  { at: 0, label: 'August 2025' },
  { at: 10, label: 'September 2025' },
  { at: 33, label: 'October 2025' },
  { at: 45, label: 'November 2025' },
  { at: 54, label: 'December 2025' },
]

function statusFor(remark: string): { label: string; color: string; bg: string } | null {
  const r = remark.toLowerCase()
  if (r.includes('not req') || r.includes('no requirement')) return { label: 'Not Required', color: 'text-red-400', bg: 'bg-red-900/30' }
  if (r === 'done') return { label: 'Done', color: 'text-green-400', bg: 'bg-green-900/30' }
  if (r.includes('need to call') || r.includes('will give update')) return { label: 'Follow Up Again', color: 'text-orange-400', bg: 'bg-orange-900/30' }
  return null
}

export function DemoFollowUpsPage() {
  const goBack = useGoBack('/leads')
  const [search, setSearch] = useState('')

  const q = search.trim().toLowerCase()
  const matches = (row: [string, string, string, string, string]) =>
    !q || row.some(field => field.toLowerCase().includes(q))

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={goBack} className="text-gray-500 hover:text-gray-300">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="page-title flex items-center gap-2">
            Demo
            <span className="text-xs font-semibold text-green-400 bg-green-900/30 px-2 py-0.5 rounded">Demo Done</span>
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">{rows.length} demo visits · Aug–Dec 2025</p>
        </div>
      </div>

      <div className="relative max-w-sm">
        <Search className="w-4 h-4 text-gray-500 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          type="text"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search by name, phone or location…"
          className="bg-gray-800 border border-gray-700 text-sm text-gray-300 rounded-lg pl-9 pr-8 py-2 w-full focus:outline-none focus:border-indigo-500"
        />
        {search && (
          <button onClick={() => setSearch('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      <div className="space-y-6">
        {q && !rows.some(matches) && (
          <p className="text-sm text-gray-500">No clients match "{search}".</p>
        )}
        {monthBreaks.map((m, mi) => {
          const end = mi + 1 < monthBreaks.length ? monthBreaks[mi + 1].at : rows.length
          const monthRows = rows.slice(m.at, end).filter(matches)
          if (monthRows.length === 0) return null
          return (
            <div key={m.label}>
              <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{m.label}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {monthRows.map(([name, phone, location, visitor, remark], i) => {
                  const status = statusFor(remark)
                  return (
                    <Card key={`${m.label}-${i}`}>
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-sm font-semibold text-gray-100 truncate">{name}</h3>
                        {status && <Badge color={status.color} bg={status.bg}>{status.label}</Badge>}
                      </div>
                      <div className="mt-2 space-y-1.5 text-xs text-gray-400">
                        <div className="flex items-center gap-1.5"><Phone className="w-3 h-3 shrink-0" /> {phone}</div>
                        {location && (
                          <div className="flex items-start gap-1.5"><MapPin className="w-3 h-3 shrink-0 mt-0.5" /> {location}</div>
                        )}
                        {visitor && <div className="text-gray-500">Visited by: {visitor}</div>}
                        {remark && <p className="text-gray-500 whitespace-pre-wrap pt-1">{remark}</p>}
                      </div>
                    </Card>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
