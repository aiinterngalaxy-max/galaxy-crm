import { ArrowLeft, Shapes } from 'lucide-react'
import { Card } from '../../components/ui/Card'
import { useGoBack } from '../../hooks/useGoBack'

export function IconsPage() {
  const goBack = useGoBack('/projects')
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={goBack} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-100 hover:bg-gray-800" aria-label="Back">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="page-title">Icons</h1>
          <p className="text-sm text-gray-500 mt-0.5">Icon making</p>
        </div>
      </div>
      <Card>
        <div className="py-16 text-center text-gray-500 flex flex-col items-center gap-2">
          <Shapes className="w-8 h-8 text-gray-600" />
          <p className="text-sm">Nothing here yet.</p>
        </div>
      </Card>
    </div>
  )
}
