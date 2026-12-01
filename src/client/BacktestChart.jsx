import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

export default function BacktestChart({ data }) {
  return (
    <div className="chart-container">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 10, right: 12, left: 0, bottom: 42 }}>
          <CartesianGrid stroke="#e8edf2" vertical={false} />
          <XAxis dataKey="name" angle={-10} textAnchor="end" interval={0} height={54} tick={{ fill: '#657286', fontSize: 12 }} />
          <YAxis tick={{ fill: '#657286', fontSize: 12 }} />
          <Tooltip formatter={(value) => [Number(value).toLocaleString('it-IT', { maximumFractionDigits: 3 }), 'MAE']} />
          <Legend />
          <Bar dataKey="mae" name="MAE" fill="#287c67" radius={[6, 6, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
