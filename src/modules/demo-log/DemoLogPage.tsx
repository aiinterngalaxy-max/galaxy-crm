import { PlayCircle } from 'lucide-react'
import { Card } from '../../components/ui/Card'

export function DemoLogPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">Demo Log</h1>
        <p className="text-sm text-gray-500 mt-0.5">Track employee demo visits — products carried and location.</p>
      </div>

      <Card>
        <div className="text-center py-12 text-gray-500">
          <PlayCircle className="w-8 h-8 mx-auto mb-2 opacity-50" />
          <p className="text-sm">No demos logged yet.</p>
        </div>
      </Card>
    </div>
  )
}
